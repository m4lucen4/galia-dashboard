# Social publishing (LinkedIn, Instagram and Facebook Pages)

Publishing a publication (`projectsPreview` row) to the social networks the user connected is moving from n8n to Supabase. This document describes the new pipeline. The migration plan and its status live in `odd/tasks/social-publishing-migration.md`.

> **Video:** Instagram Reels and Stories and LinkedIn video (formats, `video_id`, processing polls, upload progress) are described in "Formats and video". The client half (format selector, video checks and previews) is behind the switch `VITE_SOCIAL_VIDEO=true` (see `docs/social-publishing-ui.md`, "Video formats"); with it off the client sends no `format` and publishes `image` exactly as before.
>
> **Facebook Pages:** a third network on the same queue (`network = 'facebook'`, `account_kind = 'facebook_page'`, formats `image` and `video`), described in "Facebook Pages". The Edge pipeline only; n8n never publishes to Facebook.
>
> **Status:** phase 1 (database foundation), phase 4 (publishers, worker) and phase 5 server (entry function, browser read access, failure emails). n8n still publishes in production until the cutover phase. The phase 1 migration is applied; the worker `process-publication-targets` is deployed and **not scheduled until the cutover** (no cron). The phase 5 migrations are split: `20261119000100` (read access, realtime, notices) is applied **before the client ships**; `20261119000200` (cron) and `20261119000300` (publishDate conversion) are **prepared and applied only at the cutover** (see "Phase 5: entry function, read access, notices and cutover").

## Model

One publication has **one target per selected network**. Each target is published by its own network publisher and keeps its own state, attempts, error and post id. A failure on one network never blocks or repeats another.

| Table | Purpose |
|---|---|
| `publication_targets` | One row per publication and network. Only one current row per pair (`archived_at is null`); archived rows are history. |
| `publication_target_attempts` | Content-free log of each attempt: outcome, error code and kind, bounded diagnostics. |
| `publication_target_uploads` | Resumable upload progress of a target across worker runs (see "Formats and video"). service_role only. |

Writes are service_role only. Since `20261119000100` the people who may read the publication can also `select` **some columns of `publication_targets`** through RLS (see "Browser read access"); `publication_target_attempts` and `anon` have no browser access. They never store tokens or credentials.

### Target states

| Status | Meaning | Next |
|---|---|---|
| `pending` | Waiting for `run_at` (scheduled, publish-now, or automatic retry). | `running` |
| `running` | Leased by a worker. | `published`, `pending` (transient retry), `failed`, `needs_action` |
| `published` | Posted. `external_post_id` and `published_at` are set. | — |
| `failed` | Permanent error, or transient retries exhausted. | Manual retry |
| `needs_action` | The user must fix something (reconnect, crop, edit text) or check an unknown outcome. | Manual retry |
| `cancelled` | Unscheduled before running. | — |

### Error kinds

| Kind | Example | Behaviour |
|---|---|---|
| `transient` | Network down, 5xx, rate limit, publish window too short | Automatic retry with backoff (1, 2, 4 ... minutes, at most 1 hour, or the provider's hint), up to `max_attempts` (5). Then `failed`. |
| `action_required` | Expired token, `permission_missing`, `invalid_account`, image not valid, text too long, `outcome_unknown` | `needs_action`. The user fixes it (or checks the network) and retries. |
| `permanent` | The network rejected the request itself (`invalid_request`, `provider_rejected`, `api_version_unsupported`) | `failed`. The user changes the content or retries once the cause is gone. |

### Never publish twice

Before an irreversible call (for example Instagram `media_publish`, LinkedIn `POST /rest/posts` or the Facebook published photo, feed or video call), the publisher calls `publication_target_checkpoint` with `side_effect_pending = true`. If the worker dies before `publication_target_finish`, the expired lease turns the target into `needs_action` with `error_code = 'outcome_unknown'` instead of retrying. A `transient` failure reported after that checkpoint (timeout, 5xx) is turned into the same `outcome_unknown`, and a later checkpoint cannot clear the flag; only finish or recovery does. A manual retry of that target requires `p_acknowledge_unknown_outcome = true`, which the UI asks for after the user has checked the network.

**`notPublished` (`p_not_published`).** The only way to retry automatically after the guard is a definitive provider answer to the irreversible call, which proves nothing was published. The publisher sets `notPublished = true` only for this explicit allow-list:

| Network | Definitive answers (allow-list) |
|---|---|
| Instagram (Graph) | error code 4, 17, 32, 613 or 9, or HTTP 429 (rate limit); 190 (token); 10 and 200-299 (permission); 100 (invalid parameter); 368 (restricted) |
| Facebook (Graph) | the same list as Instagram |
| LinkedIn | HTTP 400, 401, 403, 422 or 429 with a JSON body |

Never `notPublished` (checked first, they win over the list): Graph code 1 or 2, `is_transient = true`, subcodes 2207xxx, HTTP 408 and 5xx, network errors and timeouts, an answer without `id` / `x-restli-id`, a body that is not JSON, and every answer not on the list. All of those after the publishing checkpoint are `outcome_unknown` (`action_required`). The worker forwards the flag as `p_not_published` and drops it when the code is `outcome_unknown`; `publication_target_finish` only honours it when the target had `side_effect_pending`.

When honoured, `finish` does not convert a transient failure to `outcome_unknown` (so it goes back to `pending` with the provider's retry hint) and it **resets `step` to `'processing'`, keeping `step_state`**. The next attempt therefore re-polls readiness (containers / images) and publishes again, with the same containers, image URNs or Facebook photo ids, instead of resuming at `'publishing'`, which both publishers always treat as an unknown outcome (`outcome_unknown`, no network call to publish). That check runs first, before account and payload validation.

**Publish window.** Before setting the guard, a publisher checks `deadline - now` against the timeout of its irreversible call plus a 5 s margin (30 s for Instagram and LinkedIn; Facebook 30 s for photos and 60 s for a video). If less remains it returns transient `processing` (retry after 30 s) keeping the checkpointed state: no checkpoint with the guard and no network call.

**Starting over.** Publishing again after a success requires `publication_targets_reset` first; `publication_targets_schedule` refuses with `already_published`. Both `publication_targets_schedule` and `publication_targets_reset` also refuse with `confirmation_required` while any current target has `error_code = 'outcome_unknown'`, unless the last parameter `p_acknowledge_unknown_outcome` (default `false`) is `true`: replacing or clearing a target whose post may exist is as risky as retrying it.

## RPCs

All are `SECURITY DEFINER`, `search_path = ''`, executable only by `service_role`.

### Actor RPCs

Called by an Edge Function after it resolves the actor through Supabase Auth. Authorization is the same as publication iteration: admin, preview owner, or the project's owner or assigned editor. Unknown and foreign publications both return `forbidden`, including publications without an owner (the check never evaluates to NULL).

| RPC | Purpose |
|---|---|
| `publication_targets_schedule(actor, preview, request, run_at, targets, acknowledge_unknown_outcome default false)` | Schedule (`run_at` in the future) or publish now (`run_at` = now). `targets` is `[{network, accountKind, accountExternalId, accountName?, format?, storyImageUrl?, videoPosition?}]`, one per network (up to three; Facebook: `facebook` / `facebook_page`, the Facebook Page id, formats `image` and `video`); `format` defaults to `image` and must be allowed for the network, video formats need the publication's video, `storyImageUrl` (only with `story_image`) chooses the story photo and `videoPosition` (only with `carousel_video`) places the video in the carousel (see "Formats and video"). Idempotent per `(actor, request)`: a replay returns the current targets, even after a reset (send a new request id for a new action). Replaces current unpublished targets; `confirmation_required` over an `outcome_unknown` target unless acknowledged. |
| `publication_target_retry(actor, target, acknowledge_unknown_outcome)` | Retry one `failed` or `needs_action` target now. Resets its attempts. |
| `publication_targets_reset(actor, preview, acknowledge_unknown_outcome default false)` | Unschedule, or prepare to publish again. Archives current targets and clears the legacy columns; `confirmation_required` over an `outcome_unknown` target unless acknowledged. |

`run_at` is a real instant (`timestamptz`). The client converts the Europe/Madrid wall-clock time the user picks; it must stay between 5 minutes in the past and 366 days in the future.

### Worker RPCs

Every write is fenced by the `leaseToken` returned by `claim`; a stale worker gets `lease_lost`.

| RPC | Purpose |
|---|---|
| `publication_targets_claim(limit, lease_seconds)` | First recovers expired leases (see "Never publish twice"), then leases up to `limit` (1–20) due `pending` targets. |
| `publication_target_payload(target, lease)` | Content at publish time (see "Payload"): text = main version, else `description_rich`; images = `image_data` entries whose status is not `not_selected`, in order, each with its per-network variant when one exists (for `story_image` exactly one original: the chosen photo); `video` for the video formats and `videoPosition` for `carousel_video` (see "Mixed carousel"). Stable read; `lease_lost` when the lease is not ours. |
| `publication_target_checkpoint(target, lease, step, step_state, side_effect_pending, lease_seconds)` | Saves publisher progress (container ids, upload URNs; never secrets, max 4 KB) and extends the lease. |
| `publication_target_finish(target, lease, outcome, external_post_id, permalink, error_code, error_kind, retry_after_seconds, diagnostics, not_published default false)` | Records the attempt result. `outcome` is `published` or `failed`. `not_published = true` (definitive provider rejection of the irreversible call, see "Never publish twice") keeps a transient failure retryable and resets `step` to `'processing'`. A transient `processing` failure of a non-`image` target is a processing poll, not an attempt (see "Processing polls"). |

### Payload

`publication_target_payload` returns one JSON object:

```json
{
  "targetId": "…", "previewId": 12, "ownerId": "<uuid>", "network": "instagram", "format": "image",
  "accountKind": "instagram_business", "accountExternalId": "1784…",
  "title": "…", "weblink": "https://…" , "text": "main version, else description_rich",
  "images": [
    { "url": "https://…/publication-variants/12/instagram/<uuid>.jpg", "sourceUrl": "https://…/original.png",
      "isVariant": true, "width": 1080, "height": 1350 },
    { "url": "https://…/original2.jpg", "sourceUrl": "https://…/original2.jpg",
      "isVariant": false, "width": null, "height": null }
  ],
  "video": null, "videoPosition": null,
  "step": null, "stepState": {}
}
```

- `video` is `null` for `image` and `story_image`, and for a video format whose video no longer exists (see "Formats and video"). For `reel`, `story_video`, `video` and `carousel_video` it is `{"storagePath": "<project_id>/<id>.mp4", "posterPath": "<project_id>/<id>.jpg" | null, "bytes", "durationMs", "width", "height", "faststart"}`. The database does not know the public host: the worker builds the public URLs of bucket `project-videos` from `SUPABASE_URL` (see `PublishVideo` below).
- `videoPosition` is `null` for every format except `carousel_video`, where it is the resolved 0-based index of the video among the carousel items (see "Mixed carousel").
- `images` keeps the order of `image_data` and skips entries with status `not_selected`, without url, or that are not objects.
- For each entry the function looks for a `publication_media_variants` row with the **same preview, the same network and `source_url` = the entry url** (phase 3, `docs/social-media-variants.md`). When there is one, `url` is its `public_url`, `isVariant` is `true` and `width`/`height` come from the row. A variant is used only for its own network: the other network receives the original. `story_image` never uses variants: stories are 9:16, so its `images` is the one original the user chose (`isVariant` false, `width`/`height` null; see "Story image choice") and the publisher takes `images[0]`. Without a variant, `url` = `sourceUrl`, `isVariant` is `false` and `width`/`height` are `null` (original dimensions are never measured on the server; the publishers let the network judge them, and the Facebook publisher only reads the weight of originals, see "Facebook Pages").
- `ownerId`, `network` and `accountExternalId` are what the worker needs to fetch the owner's credentials (see below). The payload never contains tokens.
- The migration reads `publication_media_variants` at run time only (created by `20261118000600`, applied before this one in production); it is `SECURITY DEFINER`, `stable`, `service_role` only.

### Error codes raised


`invalid_request`, `forbidden`, `conflict`, `invalid_project`, `run_at_out_of_range`, `in_progress`, `already_published`, `not_retryable`, `confirmation_required` (retry, schedule and reset over an unknown outcome), `video_required`, `video_limits`, `story_image_invalid` and `video_position_invalid` (schedule, see "Formats and video"), `lease_lost`. The entry function maps all of them except `lease_lost` to its own closed codes (see below).

## Formats and video

Migration `20261122000100_video_publication_targets.sql` (task `odd/tasks/social-video-publishing.md`, T3; apply after `20261120000100` and `20261121000100`). The publishers are `_shared/social-publish-instagram.ts`, `_shared/social-publish-linkedin.ts` and, since Facebook Pages, `_shared/social-publish-facebook.ts`; the client sends a `format` per target only with `VITE_SOCIAL_VIDEO=true` (task T4), otherwise none (`image`).

### Formats

`publication_targets.format` is one of `image`, `reel`, `story_image`, `story_video`, `video`, `carousel_video`. A table check (so even `service_role` cannot store another pair) allows:

| Network | Formats |
|---|---|
| Instagram | `image` (post or carousel), `reel`, `story_image`, `story_video`, `carousel_video` |
| LinkedIn | `image`, `video` |
| Facebook | `image` (one or several photos), `video` |

`isVideoFormat(format)` (same file) is true for the formats that carry a video: `reel`, `story_video`, `video` and `carousel_video`.

`publication_targets_schedule` raises `invalid_request` for any other pair (and for a `format` that is not a string). A missing or `null` format is `image`, validated and published exactly as before. The entry function (`publish-publication`) accepts an optional `format` per target and refuses the same pairs with `invalid_request` before calling the database.

`publication_target_payload` for `story_image` returns exactly one original image (the chosen photo, see "Story image choice"); stories carry no caption.

### Story image choice (`story_image_url`)

Migration `20261124000100_story_image_choice.sql` (task `odd/tasks/social-video-publishing.md`, T7, spec S13; apply after `20261122000100` and `20261123000100`). An Instagram story is one image or one video, so for `story_image` the user chooses which selected photo is published. Additive and idempotent.

- `publication_targets.story_image_url text null`: only for `story_image` (table check, also at most 2048 characters). It is the `image_data` `url` (the original, never a feed variant) of a published photo of the publication (`status` not `not_selected`). `authenticated` can read the column (column-level `SELECT`, like the other readable columns).
- `publication_targets_schedule` accepts an optional `storyImageUrl` per target:

| Case | Result |
|---|---|
| `story_image` with `storyImageUrl` equal to the `url` of a published photo | Stored as `story_image_url`. The match is exact (case and whitespace), by url, not by position. |
| `story_image` without `storyImageUrl` (or JSON `null`) | Stores the first published photo of the publication, in order. |
| `story_image` and the publication has no published photo | No schedule-time error, as before: `story_image_url` stays null and the publisher answers `story_image_missing`. |
| `storyImageUrl` that is not a string, empty, not a published photo of this publication (not in `image_data`, `not_selected`, url of another publication), or sent with another format | `story_image_invalid` (nothing is written). |

  Rescheduling archives the old rows and inserts new ones with the value, exactly like `format` and `video_id`; retry keeps it; a replay of the same request returns the current targets before any of this is evaluated.
- `publication_target_payload` for `story_image`: `images` is exactly one element, the original of `story_image_url` (never a variant: `url` = `sourceUrl`, `isVariant` false) while it is still a published photo of the publication. If the user deselected or removed that photo after scheduling, `images` is `[]` (the choice is not silently replaced by another photo) and the Instagram publisher answers `story_image_missing`. A `story_image` target without a stored choice (scheduled before this migration) keeps its old meaning: the first published photo, as the only element.
- Instagram publisher: a `story_image` payload without images returns `failed("story_image_missing", "action_required", {step: "validate", format})` before any network call (it was the generic `no_images` before). A non-https url keeps `media_url_invalid`.

### Mixed carousel (`carousel_video`, `video_position`)

Migration `20261125000100_instagram_mixed_carousel.sql` (task `odd/tasks/social-video-publishing.md`, T6, specs S12 and S14, server half; apply after `20261124000100`). Instagram only: the published photos of the publication in their order **plus the publication video in one carousel post** (Instagram carousels hold up to 20 items, images, videos or a mix). `image` stays photos only and LinkedIn is unchanged (`carousel_video` on LinkedIn is refused by the table check and by `invalid_request`). Additive and idempotent.

- Table: the format check gains `carousel_video`, the network/format check allows it for Instagram only, and `video_id` may be set for it (copied from the publication like `reel`). `publication_targets.video_position integer null`: only for `carousel_video` (table check, `0..19`), the 0-based index of the video among the carousel items; null means last. `authenticated` can read the column (column-level `SELECT`, like `format` and `story_image_url`); `private.publication_targets_summary` returns it as `videoPosition` (the stored value, null = last; the key is present, null, for every other format).
- `publication_targets_schedule` (same signature, copy of the live body of `20261124000100` plus the blocks below):

| Case | Result |
|---|---|
| `carousel_video` and the publication has no video (or it is not of its project) | `video_required`. |
| Video outside the project limits (3 s - 5 min, 75000 - 100000000 bytes; Instagram documents no stricter carousel video limit, to confirm in the real test) | `video_limits`. |
| No published photo, or published photos + the video over 20 items | `invalid_request` (the editor never sends it). |
| `videoPosition` an integer in `0..published photos` | Stored as `video_position`. |
| No `videoPosition` (or JSON `null`) | `video_position` stays null: last. |
| `videoPosition` not a JSON integer, negative, over the number of published photos, or sent with another format | `video_position_invalid` (nothing is written). |

  The number of published photos uses the payload filter (`status` not `not_selected`, with url). Rescheduling archives the old rows and inserts new ones with `format`, `video_id` and `video_position` like any other column, so switching format clears the position.
- `publication_target_payload` for `carousel_video`: `images` exactly as for `image` (published photos with the Instagram variants), `video` as for `reel`, and `videoPosition` resolved against the photos still published: null or beyond the images = last (the number of images), so deselecting a photo after scheduling never leaves it out of range. A deleted video gives `video: null` (the publisher answers `video_missing`) and no photos give `images: []` (`no_images`).
- `publication_target_finish` is unchanged: the processing-poll exemption of `20261122000100` is keyed on `format <> 'image'`, so `carousel_video` polls are not attempts and give up after 60 minutes (`media_processing_timeout`).
- Instagram publisher (`_shared/social-publish-instagram.ts`): validation before any network call (`video_missing`, `no_images`, `too_many_images` over 20 items counting the video, `media_needs_crop`/`media_format` on the photos, `caption_too_long`, `media_url_invalid`), then one child container per item **in final order** (photo: `image_url`, `is_carousel_item=true`, exactly as the image carousel; video: `media_type=VIDEO`, `video_url`, `is_carousel_item=true`), each id checkpointed (`containers`); every child is polled until `FINISHED` (5 s interval, 30 s in-run window like the video formats, then `failed("processing", "transient", {step: "containers", reason: "media_processing"}, 60)` and the next run resumes with the checkpointed ids); a child in `ERROR` is `media_rejected` / `action_required` with the item `index`; then the `CAROUSEL` container (`children`, caption), polled the same way (step `processing`), then the single `media_publish` with the existing never-publish-twice rules (checkpoint with `side_effect_pending` first; only an allow-listed definitive rejection is `notPublished`; anything else is `outcome_unknown`, and a resume after the checkpoint never publishes or creates anything). The fingerprint of the checkpointed state includes the format, caption, photo urls, video url and the video position, so a changed position, video or caption never reuses stale children; `image`, `reel` and story paths and the image fingerprint are unchanged. Instagram crops every carousel item to the ratio of the first one (a video first with photos of another ratio is a client-side warning).
- `video_position_invalid` can only come from the schedule (entry 422); it never reaches a target, so it has no failure-email text.

### Video reference (`video_id`)

`publication_targets.video_id uuid null references project_videos(id) on delete set null`, only for `reel`, `story_video`, `video` and `carousel_video` (table check). Scheduling such a target copies `projectsPreview.video_id` into it, provided that video still belongs to the publication's own project. Schedule-time checks, all before anything is written:

| Error | When |
|---|---|
| `video_required` | A video format and the publication has no video (or the video is not of its project). |
| `video_limits` | `story_video`: duration over 60000 ms or size over 100000000 bytes. `reel`, `video` and `carousel_video`: outside the project limits (3 s - 5 min, 75000 - 100000000 bytes). |

Deleting the video afterwards (or its project) sets `video_id` to null: the target keeps its format, the payload carries `video: null`, and the publisher answers `video_missing` (`action_required`, diagnostics `{step: "validate", format}`) before any network call. Image targets never reference a video, even when the publication has one.

### Types (`_shared/social-publisher.ts`)

```ts
type PublishFormat = "image" | "reel" | "story_image" | "story_video" | "video" | "carousel_video";
interface PublishTarget { /* ... */ format: PublishFormat }
interface PublishVideo { url: string; posterUrl: string | null; bytes: number; durationMs: number; width: number; height: number; faststart: boolean }
interface PublishPayload { /* text, title, weblink, images */ video: PublishVideo | null; videoPosition: number | null }  // videoPosition: carousel_video only, resolved
interface PublishContext { /* ... */ uploads: UploadStateStore }   // see "Upload progress"
```

`PublishVideo.url` and `posterUrl` are public URLs of bucket `project-videos` (`<SUPABASE_URL>/storage/v1/object/public/project-videos/<path>`), built by `social-publication-store.ts` from the payload paths. The worker refuses any other URL (see "Image and video URLs").

### Processing polls

A publisher of a non-`image` format whose network is still processing the media (Instagram container `IN_PROGRESS`, LinkedIn video not yet `AVAILABLE`, or a multi-part upload still in progress across runs) returns `failed("processing", "transient", {step, ...}, <seconds>)` after checkpointing its ids. `publication_target_finish` treats that as a **poll**, not an attempt:

- The claim counted the run; the poll gives it back (`attempts` is decremented, never below 0), so any number of polls fit in a target's life. The next run is due after the publisher's hint (at least 10 s, 60 s by default).
- `publication_targets.processing_started_at` records the first poll of a continuous phase. When a poll arrives 60 minutes or more after it, the target fails instead: `media_processing_timeout`, `permanent` (`failed`). Nothing was published, so the user may retry (a retry clears the clock and attempts). Any other outcome (a different failure, a publish) also closes the phase; the next phase gets a fresh 60 minutes.
- A transient failure reported after the irreversible-step guard is still turned into `outcome_unknown` (never a poll).
- Each poll is logged in `publication_target_attempts` as `retry_scheduled` with code `processing`.
- **Targets of format `image` keep their old behaviour**: `processing` counts as an attempt (up to `max_attempts`) and the 30 s retry floor applies. Publishers must therefore not rely on the exemption for `image`.

### Upload progress (`publication_target_uploads`)

`(target_id uuid primary key references publication_targets(id) on delete cascade, state jsonb not null, updated_at timestamptz)`: progress that does not fit the 4 KB `step_state` (LinkedIn upload token, video URN, instructions, ETags in order). `state` is a JSON object of at most 256 KB; `updated_at` is set on every update. RLS is on, there are no policies and `anon` and `authenticated` have no grants, so only `service_role` reads or writes it. The state contains signed upload URLs: never log it. It is deleted when the target is published (inside `publication_target_finish`) and with the target; it is kept on failures so a retry can resume. The publishers reach it through `PublishContext.uploads` (`load`, `save`, `remove`, from `_shared/social-upload-state.ts`).

## Facebook Pages

Migration `20261127000100_facebook_publication_targets.sql` (task `odd/tasks/facebook-page-publishing.md`, T2; specs S4, S5; apply after `20261125000100` and `20261126000100`, the connection migration in `docs/social-connections.md`). Additive and idempotent; Instagram and LinkedIn rules are untouched. Publisher: `_shared/social-publish-facebook.ts` (`publishFacebook`), registered in `process-publication-targets`. It publishes to the Page feed with the Page access token (Graph v27.0, `graph.facebook.com`) immediately from our own queue: never with Meta's `scheduled_publish_time`.

### Target and database

| Item | Value |
|---|---|
| `network` | `facebook` (the table check, the `publication_media_variants` check and the schedule RPC accept it) |
| `account_kind` | `facebook_page`; a new table check pairs every network with its own kinds |
| `account_external_id` | the Facebook Page id (an `id` of the facebook connection `pages`); `account_name` the Page name |
| `format` | `image` or `video` (the network/format check allows `video` for facebook) |

`publication_targets_schedule` (same signature, copy of the live body of `20261125000100`) accepts up to three targets, one per network. A facebook `video` target needs the publication video within the project limits (`video_required`, `video_limits`), like LinkedIn video. `publication_target_payload` and the other RPCs are not recreated: they are network-agnostic (the variants join uses the target's network). Facebook has no legacy n8n shape: `instagramResult` / `linkedlnResult` ignore it (the legacy `state` counts every current target), and `checkSocialNetworks` keeps its `instagram` / `linkedln` keys and gains a `facebook` key `{id, name, type: 'PAGE'}` only when a facebook target is scheduled, which the dashboard reads to restore the Page selection (`publication_targets_reset` clears it as before). The entry function (`publish-publication`) refuses any other network/kind/format pair with `invalid_request` and checks the Page against the owner's facebook connection (see "Account checks").

### Formats and Graph calls

| Format | Content | Calls |
|---|---|---|
| `image`, 1 photo | the selected photo | `POST /{page-id}/photos` with `url`, `message`, `published=true` → `{id, post_id}`; the irreversible call |
| `image`, 2-20 photos | the selected photos in order | each `POST /{page-id}/photos` with `url` and `published=false` (reversible: Facebook keeps the photo unpublished about 24 h), then `POST /{page-id}/feed` with `message` and `attached_media[i]={"media_fbid":"<id>"}`; the `feed` call is the irreversible one |
| `video` | the publication video | `POST /{page-id}/videos` with `file_url` (public URL) and `description` → video id; the irreversible call. Meta processes it afterwards: the target is `published` once Graph answers the id, with no polling |

The text is the publication text, only normalised (no escaping, no hashtag or mention cap); the message limit is 63,206 characters (`commentary_too_long`, shared with LinkedIn). The token travels in the `Authorization` header (GET) or the POST body, never in a URL. After publishing, the permalink is read best effort (`GET /{id}?fields=permalink_url`; a failure leaves it null and never fails the target). `external_post_id` is the `post_id` of a single photo, the post id of `feed`, or the video id.

### Validation before any Graph call

- Order: a target already at `step = 'publishing'` is `outcome_unknown`; then the Page id (`invalid_account`), the format (`format_unsupported`), the text, and the media.
- Photos: 1-20 (`no_images`, `too_many_images`), every URL an ASCII `https` URL (`media_url_invalid`). The size rule (Meta: 10 MB per photo, `media_too_large`, `action_required`, diagnostics `{network, index, actual, limit}`) cannot use the payload, which carries no byte size, so the worker reads each **original** photo with a `HEAD` request to its public Supabase Storage URL (`Content-Length`, 8 s timeout, all photos in parallel, and only while a photo of the target is still to be uploaded). Per-network variants are skipped: they are JPEGs of at most 8 MB by table check. When the size cannot be read (no header, request failed) the photo is not blocked: Meta decides and a rejection becomes `media_rejected` / `provider_rejected`. Original dimensions and format are never measured on the server, so there is no ratio, format or pixel rule (`media_needs_crop` / `media_format` do not apply).
- Video: the payload video must exist (`video_missing`) with a valid URL (`media_url_invalid`); the project limits were checked at schedule time.

### Progress and never publishing twice

- `step_state` (4 KB limit) holds `{fp, photos, at}`: a fingerprint of the format, Page, message and URLs, the ids of the unpublished photos uploaded so far in publication order, and when the first one was uploaded. Each photo id is checkpointed (`step = 'uploading'`, `side_effect_pending = false`) as soon as it is uploaded, so a retry never uploads the same photo twice. State with another fingerprint (the publication changed) or older than 20 hours (before Facebook drops the photos) is discarded and the photos are uploaded again. Sizes are only checked while photos remain to be sent. A single photo and a video upload nothing, so the only checkpoint is the irreversible one.
- Before the irreversible call (published photo, `feed` or `videos`) the publisher checkpoints `step = 'publishing'` with `side_effect_pending = true` (see "Never publish twice"); the call timeouts are 30 s (photos) and 60 s (video), each with the 5 s margin of the publish window. Only an allow-listed definitive Graph rejection is `notPublished`: the database then resets the step to `processing` keeping `step_state`, and the retry publishes again with the uploaded photo ids. Everything else (timeout, network error, 5xx, code 1 or 2, an answer without a valid id) is `outcome_unknown`. An unexpected exception after the guard is also `outcome_unknown`.
- The uploading loop returns transient `processing` (retry after 30 s, step `uploading`) when the lease deadline is reached; any other upload failure is classified like an Instagram Graph error (`token_invalid`, `permission_missing`, `rate_limited`, `provider_unavailable`, `invalid_request` ...).

## Legacy projection

Until the client is migrated, every change writes the values the current UI and n8n use on `projectsPreview`:

| Column | Value |
|---|---|
| `state` | `scheduled` while any current target is `pending` or `running`; `published` when all are settled; `preview` after reset. |
| `instagramResult` / `linkedlnResult` | `true` (published), `false` (`failed` or `needs_action`), `notSelected` (no target or cancelled), `null` (pending or running). |
| `publishDate` | `run_at`. |
| `checkSocialNetworks` | `{instagram, linkedln}` with `{id, name, type}` or `false`; a scheduled Facebook target adds `facebook: {id, name, type: 'PAGE'}` (no legacy result column exists for it, see "Facebook Pages"). **No access tokens.** |

## Locking

Every RPC that touches a publication locks the `projectsPreview` row first and its targets second. `claim` leases targets with `FOR UPDATE SKIP LOCKED` and does not touch the publication; lease recovery takes the publication lock with `SKIP LOCKED` and retries later if busy.

## Worker `process-publication-targets`

Edge Function `supabase/functions/process-publication-targets/index.ts` (`verify_jwt = false` in `supabase/config.toml`; the secret is the only gate). Pieces: the publishers `_shared/social-publish-instagram.ts` (`publishInstagram`) `_shared/social-publish-linkedin.ts` (`publishLinkedin`) and `_shared/social-publish-facebook.ts` (`publishFacebook`) implement the contract in `_shared/social-publisher.ts`; `_shared/social-publication-store.ts` wraps the RPCs and resolves credentials.

> **Deployed but not scheduled until the cutover (T8).** Nothing calls it: no cron entry and no trigger exist. n8n publishes until then. Do not schedule it before the cutover steps (stop n8n first, convert the scheduled rows).

### Request

`POST` only (`OPTIONS` answers CORS, anything else 405), no body. Header `X-Social-Worker-Secret`: 64 hex characters, compared in constant time with the environment variable `SOCIAL_WORKER_SECRET` (same worker secret as `social-credentials-check`); missing or wrong → 401 `{code: "unauthorized"}`. A `{targetId}` body is not supported: the worker only claims.

Environment: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SOCIAL_WORKER_SECRET`. The publishers need no other variable (tokens come from `social_credentials`); `SUPABASE_URL` also defines which image URLs are accepted (see "Image and video URLs").

### Loop

1. Time budget ≈ 120 s per invocation. Claiming stops when less than 15 s remain.
2. `publication_targets_claim(3, 300)`: up to 3 due targets with a 300 s lease (the SQL first recovers expired leases). An empty claim ends the run; a full batch asks again (at most 10 batches).
3. For each claimed target, one at a time:
   1. `publication_target_payload`, then credentials (below).
   2. If less than 15 s of budget or lease remain the target is handed back instead of started: `failed`, `lease_expired`, `transient`, retry after 30 s, diagnostics `{reason: "worker_budget"}` (it costs one attempt).
   3. Image URLs are validated (see "Image and video URLs"); an invalid one finishes the target as `media_url_invalid` without resolving credentials or running the publisher.
   4. The publisher runs with a `PublishContext`: `uploads` (upload progress, see "Upload progress"); `checkpoint(step, stepState, sideEffectPending)` → `publication_target_checkpoint` with a 300 s lease (the lease end the database returns is tracked); `fetch` = `socialFetch` of `social-http.ts` (timeout, default 10 s and never beyond the deadline, `redirect: "error"`; a failure throws `SocialError`); `deadline` = `min(budget end, lease end − 20 s)`, re-evaluated after every checkpoint; `now`, `sleep`.
   5. The result goes to `publication_target_finish`: `published` → external id and permalink; `failed` → code, kind, retry-after and diagnostics. The worker sanitises first: code must match `^[a-z_]{1,60}$` (else `internal_error`), kind in the closed set (else `transient`), retry-after 1–86400, permalink https ≤ 500 characters, diagnostics cleaned (no NUL or lone surrogates, depth ≤ 4, at most 30 keys, 20 items, strings ≤ 500 characters, the access token redacted) and cut to ≤ 1800 bytes of jsonb text (the SQL limit is 2048). A `published` result whose id cannot be stored becomes `outcome_unknown` / `action_required` (a post may exist).
4. If the finish call fails for an infrastructure reason it is retried once with the same value; if that fails too the target is counted `unfinished` and lease recovery takes it (it becomes `outcome_unknown` when the publisher had set the guard, otherwise a transient retry).

### Failure handling

| Situation | Result |
|---|---|
| `LeaseLostError` (checkpoint, payload or finish answered `lease_lost`) | Stop that target, **do not finish**, count `leaseLost`. |
| Unexpected exception, publisher never set `side_effect_pending` | `finish` failed `internal_error`, `transient`, diagnostics `{errorName}` only (class name, never the message). |
| Unexpected exception after `side_effect_pending` | `finish` failed `outcome_unknown`, `action_required` (the SQL enforces the same for any transient failure after the guard). A checkpoint with `sideEffectPending = true` counts as set even if its own answer was lost. |
| No credentials | `finish` failed with the credential code below; the publisher does not run. |

### Image and video URLs

The worker validates `payload.images[].url` before running any publisher (LinkedIn downloads it; Instagram and Facebook make Meta fetch it): `https`, host equal to the host of `SUPABASE_URL`, default port only, no userinfo, and a normalised path starting with `/storage/v1/object/public/` (any bucket: user-media, projects-images, publication-variants). Anything else (other hosts, `http`, `@` tricks, signed or authenticated paths, `..` segments) finishes the target as `media_url_invalid` / `action_required` with diagnostics `{reason: "url_not_allowed", index}` (the URL is never stored).

The same guard runs on `payload.video.url` and `payload.video.posterUrl`, with one more rule: the path must start with `/storage/v1/object/public/project-videos/` (`isProjectVideoPublicUrl`). Anything else finishes the target as `media_url_invalid` / `action_required` with diagnostics `{reason: "url_not_allowed", field: "video" | "poster"}`, before credentials are resolved.

The LinkedIn publisher then downloads each image with these rules: content-type must be `image/jpeg`, `image/png` or `image/gif` (else `media_format`) and the first bytes must match it (else `media_unreadable`); the body is streamed with a hard cap of 30 MB and the read is cancelled as soon as the cap is exceeded (`media_too_large`), never buffered whole first; a declared `Content-Length` over the cap is refused without reading.

### Publisher rules

- Resume order: `step = 'publishing'` is checked first, before account or payload validation (`outcome_unknown`).
- Instagram quota: `content_publishing_limit` is read as `quota_usage` against `config.quota_total` or `config.quota_value` (and `quota_duration` for the retry hint). If the limit cannot be read the check fails open and the failure diagnostics of that attempt carry `quota_unknown: true`.
- LinkedIn commentary: the 3000 limit is measured on the escaped text that is actually posted (each reserved character costs two), not on the text the user typed.

### Credentials

Resolved with the service role from `publication_targets.owner_id` and `network`; tokens are passed to the publisher in memory only and are never logged or stored.

1. `social_connection_for_user(ownerId, network)`: no connection or `disconnected` → `not_connected`; `expired`, `revoked` or `error` → `connection_expired` (diagnostics: status and reason code); `connected` and `expiring` continue. Both are `action_required`: the user reconnects in Settings and retries.
2. `social_credentials_get(connectionId)`: Instagram → the `page_access` credential whose `externalId` = the target's `accountExternalId`; none → `page_not_authorized` (`action_required`: the page is no longer authorized, reconnect and select it again). Facebook → the same, on the facebook connection (the `page_access` credential whose `externalId` = the Facebook Page id). LinkedIn → the `user_access` credential (none → `not_connected`).

### Failure emails

After each `publication_target_finish` that answers `needs_action` or `failed`, the worker calls `publication_target_claim_notice(target)` and, when it returns a recipient, sends the email through Resend (see "Failure emails" in the phase 5 section). A failed send is logged and counted; a transient one releases the claim with `publication_target_release_notice` (backoff), a permanent one (Resend 4xx other than 408/429) leaves it closed; nothing here ever throws or changes the target. After the claim loop the worker also sweeps `publication_targets_notice_due(20)`: notices owed because a send failed earlier or because the terminal status was reached without a finish (lease recovery turning a dead run into `outcome_unknown`). The sweep stops at the first *transient* failed send (mail service down or unconfigured) and continues past a *permanent* one (that target is closed); nothing is claimed after the time budget is spent (the next run sends it). A failed send is released with backoff (see "Failure emails" in the phase 5 section) and given up after 8 attempts. Extra environment: `RESEND_API_KEY`, optional `APP_BASE_URL`.

### Answer

```json
{"claimed": 3, "published": 1, "retrying": 1, "needsAction": 1, "failed": 0, "leaseLost": 0, "unfinished": 0, "budgetReached": false, "emailsSent": 1, "emailsFailed": 0}
```

`retrying` = the target went back to `pending` (transient, includes targets handed back for lack of time), `needsAction` = `needs_action` (including `outcome_unknown`), `failed` = `failed`. The count follows the status `publication_target_finish` answered, so a transient failure that the SQL turned into `outcome_unknown` counts as `needsAction`. A claim failure before any work answers 500 `{code: "internal_error"}`.

## Error codes of a target

`error_code` is shown to the user through i18n; `error_kind` decides the behaviour (see "Error kinds"). Union of what the publishers and the worker produce:

| Code | Kind | Meaning |
|---|---|---|
| `no_images` | action_required | The publication has no selected image. |
| `too_many_images` | action_required | More images than the network accepts (Instagram carousel 20, LinkedIn multi-image 20, Facebook photos 20). |
| `media_needs_crop` | action_required | An original image has a ratio the network rejects; crop it in the publish configuration. |
| `media_format` | action_required | Format, weight, pixels or width are not valid for the network and no converted copy exists; also a LinkedIn download whose content-type is not JPEG, PNG or GIF. |
| `media_rejected` | action_required | The network refused the image (Instagram container `ERROR`, LinkedIn image processing failed, invalid media code). |
| `caption_too_long` | action_required | Instagram caption over the limit (also when the text has too many characters). |
| `commentary_too_long` | action_required | LinkedIn commentary over 3000 characters, measured on the escaped text actually posted; Facebook message or video description over 63,206 characters. *(emitted by the publishers' validation; not in the original list)* |
| `too_many_hashtags` | action_required | Instagram: more than 30 hashtags. |
| `too_many_mentions` | action_required | Instagram: more than 20 mentions. |
| `rate_limited` | transient | Provider rate or publishing quota; retried with the provider's hint. |
| `processing` | transient | The network is still processing the media (retried after about 60 s), or too little time was left to publish safely (retried after 30 s). For non-`image` formats it is a poll, not an attempt (see "Processing polls"). |
| `media_processing_timeout` | permanent | The network was still processing the media (or the upload still in progress) after 60 minutes. Nothing was published; retry. |
| `video_missing` | action_required | The publication's video was deleted after scheduling; pick one again and reschedule. |
| `story_image_missing` | action_required | The photo chosen for a `story_image` target is no longer a published photo of the publication (deselected or removed after scheduling): choose another photo and reschedule. |
| `format_unsupported` | action_required | The publisher does not know the target's format for that network (LinkedIn and Facebook publishers; the entry function already refuses invalid pairs with `invalid_request`). |
| `container_expired` | transient | Instagram container expired or was lost; created again on the next attempt. |
| `token_invalid` | action_required | Expired or invalid token (HTTP 401 / Graph code 190): reconnect. |
| `permission_missing` | action_required | A required permission was not granted or was removed (Graph 10 / 200-299 / HTTP 403, LinkedIn 403). |
| `account_restricted` | action_required | The account cannot publish (restriction, PPA / 2FA requirement). |
| `provider_unavailable` | transient | Network error, timeout, 5xx / 408. |
| `invalid_request` | permanent | The network rejected the request itself (HTTP 400 / 422 on LinkedIn). |
| `not_connected` | action_required | No connection, disconnected, or no stored token (worker). |
| `connection_expired` | action_required | The connection expired, was revoked or errored (worker). |
| `page_not_authorized` | action_required | Instagram: no page token for the selected business account; Facebook: no page token for the selected Page (worker). |
| `outcome_unknown` | action_required | The irreversible call may have happened (anything after the publishing checkpoint that is not an allow-listed definitive rejection); never retried automatically, manual retry, schedule and reset need acknowledgement. |
| `lease_expired` | transient | The lease ran out (SQL recovery) or the worker handed the target back for lack of time. |
| `internal_error` | transient | Unexpected failure inside the worker or a publisher. |

Also emitted by the publishers in their current form (kinds as in the source, `_shared/social-publish-*.ts`; re-sync this table when they change): `provider_rejected` (permanent, the network refused the request without a specific reason), `provider_response_invalid` (transient, unreadable answer), `api_version_unsupported` (permanent, LinkedIn 426), `invalid_account` (action_required, the stored account id is not valid), `media_url_invalid` (action_required, an image URL is not a valid https URL, or the worker refused it because it is not a public object of this Supabase project), `media_too_large` and `media_unreadable` (action_required, LinkedIn image download: over 30 MB, empty, or bytes that do not match the content-type; `media_too_large` is also the Facebook photo over 10 MB found by the `HEAD` size check, see "Facebook Pages").

## Phase 5: entry function, read access, notices and cutover

Server side of the client (S23). The client switch `VITE_SOCIAL_PUBLISHING_EDGE` that gated it during the cutover has been removed: the client always uses this pipeline.

### Entry function `publish-publication`

`supabase/functions/publish-publication/index.ts` (support in `_shared/social-publication-entry.ts`). `verify_jwt = false` in `supabase/config.toml`: the handler validates identity itself.

- `POST` only (`OPTIONS` answers CORS like `iterate-publication`, anything else 405). Header `Authorization: Bearer <user JWT>`; the user id comes from Supabase Auth `GET /auth/v1/user` (never a decoded JWT); missing, malformed or rejected token → 401 `unauthorized`.
- Body JSON of at most **8 KB** (declared length and streamed bytes are both capped, UTF-8 strict). Unknown keys and unknown actions are `invalid_request`.
- All writes and access decisions are service-role RPCs (`publication_targets_owner`, `_schedule`, `publication_target_retry`, `publication_targets_reset`); the browser never writes the tables.

| `action` | Body | Effect |
|---|---|---|
| `schedule` | `previewId` (bigint as string, number accepted), `requestId` (uuid), `runAt` (strict ISO 8601 instant **with** `Z` or an offset `±hh:mm`; a wall-clock without offset, and impossible dates or times such as `2026-02-30`, `T24:00` or `T10:60`, are refused), `targets` (1-3 of `{network, accountKind, accountExternalId, accountName?, format?, storyImageUrl?, videoPosition?}`; `format` is one of the formats of the network, default `image`, otherwise `invalid_request`; `storyImageUrl` is only accepted with `story_image` and must be a plain `https` url of at most 2000 characters without whitespace, otherwise `story_image_invalid`; `videoPosition` is only accepted with `carousel_video` and must be a JSON integer `0..19`, otherwise `video_position_invalid`; `null` counts as absent for both; the url is forwarded unchanged and the database checks it against the publication's published photos, and checks the position against their number), `acknowledgeUnknownOutcome?` | `publication_targets_schedule` with `runAt` normalised to UTC; the database enforces the range (5 minutes in the past to 366 days ahead). |
| `publishNow` | Same without `runAt` | `runAt` = now, then wakes the worker. |
| `retry` | `targetId` (uuid), `acknowledgeUnknownOutcome?` | `publication_target_retry`, then wakes the worker. |
| `reset` | `previewId`, `acknowledgeUnknownOutcome?` | `publication_targets_reset` (unschedule / publish again). |

`acknowledgeUnknownOutcome` is `true` only after the user checked the network (outcome_unknown); without it the database answers `confirmation_required`.

**Account checks (`schedule`, `publishNow`).** After `publication_targets_owner(actor, preview)` proved the actor may act on the publication (a stranger gets `forbidden` and learns nothing about connections), the function reads the **publication owner's** connection per requested network (`social_connection_for_user`, no tokens): a missing connection or a status other than `connected`/`expiring` is `account_not_connected`; Instagram needs `accountKind = instagram_business` and `accountExternalId` among the connection's pages; LinkedIn `linkedin_person` needs the connection's own account id (or the member entry of its pages) and `linkedin_organization` an `ORGANIZATION` page; Facebook needs `accountKind = facebook_page` and `accountExternalId` among the pages (Facebook Page ids) of the owner's facebook connection (a missing, disconnected or expired facebook row is `account_not_connected`); anything else is `account_not_allowed`. The stored account name replaces the one the browser sent.

**Worker wake.** After a successful `publishNow` or `retry` the function posts to `<SUPABASE_URL>/functions/v1/process-publication-targets` with `X-Social-Worker-Secret` = `SOCIAL_WORKER_SECRET` (64 hex), fire and forget (`EdgeRuntime.waitUntil` when available, 145 s timeout like the generation wake, https only). A missing secret, a transport error or a slow worker never changes the answer; the persisted target and the cron job are the recovery path.

**Answer.** `200 {"targets": [...]}` (the `private.publication_targets_summary` shape: `id, network, format, status, runAt, attempts, maxAttempts, errorCode, errorKind, accountKind, accountName, externalPostId, permalink, publishedAt, storyImageUrl, videoPosition`) or `{code, message, retryable}` with a Spanish message. Provider and database text never cross the boundary; logs carry the code and the error class only, never a token.

| Code | HTTP | Retryable | When |
|---|---|---|---|
| `invalid_request` | 400 (405 for a wrong method) | no | Malformed body, ids, `runAt`, targets; unknown action or key; body over 8 KB. |
| `unauthorized` | 401 | no | No, malformed or rejected bearer token. |
| `forbidden` | 403 | no | Unknown or foreign publication or target (indistinguishable). |
| `conflict` | 409 | no | The request id or target belongs to another publication. |
| `invalid_project` | 422 | no | The publication has no owner. |
| `run_at_out_of_range` | 422 | no | `runAt` outside the allowed window. |
| `in_progress` | 409 | yes | A target is running right now. |
| `already_published` | 409 | no | Scheduling over a published target (reset first). |
| `video_required` | 422 | no | A video format and the publication has no video of its project. |
| `video_limits` | 422 | no | The video exceeds the limits of the format (stories: 60 s and 100 MB). |
| `story_image_invalid` | 422 | no | `storyImageUrl` malformed, sent with a format other than `story_image`, or not a published photo of the publication. |
| `video_position_invalid` | 422 | no | `videoPosition` is not an integer, is sent with a format other than `carousel_video`, or is beyond the number of published photos. |
| `not_retryable` | 409 | no | The target is not `failed`/`needs_action`, or is archived. |
| `confirmation_required` | 409 | no | An `outcome_unknown` target needs `acknowledgeUnknownOutcome`. |
| `account_not_connected` | 409 | no | The owner has no usable connection for that network. |
| `account_not_allowed` | 422 | no | The account is not one of the connection's pages. |
| `internal_error` | 500 | yes | Anything else (Auth or database unavailable, unexpected SQL error, malformed answer). |

Environment: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY` (Auth `/user`), `SOCIAL_WORKER_SECRET` (wake).

### Browser read access

Migration `20261119000100_publication_targets_read_and_notices.sql` (apply **before the client ships**; it changes nothing n8n reads or writes).

- `authenticated` gets `select` on `publication_targets` **by column** (the table-level privilege is revoked) under an RLS policy that reuses the `projectsPreview` rule: `private.preview_access_allowed(owner, project)` evaluated on the target's preview (admin, publication owner, project owner or assigned editor; `coalesce(..., false)`, so no NULL leaks). Strangers, users without a session and `anon` read nothing; every write stays service_role only.
- Readable columns: `id, preview_id, network, status, run_at, attempts, max_attempts, error_code, error_kind, account_kind, account_name, external_post_id, permalink, published_at, archived_at, updated_at`. Everything else (`lease_token`, `lease_expires_at`, `step`, `step_state`, `diagnostics`, `owner_id`, `requested_by`, `schedule_request`, the notice columns) is **not readable** from the browser, so the client must list its columns: `select *` is refused (`permission denied for table publication_targets`). Filter `archived_at is null` for the current targets. With `VITE_SOCIAL_VIDEO=true` the client also asks for `format` (to show it after a reload); while the column is not granted to `authenticated` the database refuses that read, and the client falls back to the columns above for the rest of the session and keeps the format it learned from the function answers (which do carry `format`). Migration `20261123000100` grants `format` to `authenticated` (so the format survives a reload), `20261124000100` grants `story_image_url` (the photo chosen for a `story_image` target, see "Story image choice") and `20261125000100` grants `video_position` (the position of the video of a `carousel_video` target, see "Mixed carousel"); until the corresponding migration is applied a read that lists `story_image_url` is refused like any ungranted column.
- `publication_target_attempts` has **no** browser privilege (the client never reads it): the RLS policy and its helper stay in place, but without a grant they are inert. A future screen must grant specific columns first.
- The RPC `publication_targets_owner(actor, preview)` (service_role only, used by the entry function) authorizes the actor with the same rule as the other actor RPCs and returns the publication owner: `forbidden` for unknown or foreign publications, `invalid_project` without owner.

### Realtime

The same migration adds `publication_targets` (not the attempts table) to the `supabase_realtime` publication when it exists and is not `FOR ALL TABLES` (plain Postgres in tests has none; a `FOR ALL TABLES` publication already includes it). Subscribers receive changes only for rows their RLS policy allows. UPDATE and DELETE carry the default replica identity (primary key); a status change arrives as the new row. Not verified against a real Supabase Realtime server with column-level grants: check the live updates once when the client switch is first turned on, and fall back to polling the explicit columns if the payload is refused.

### Failure emails

Columns `notified_status` / `notified_at` on `publication_targets` (check: null or `needs_action`/`failed`, both set or both null), plus `notice_attempts integer not null default 0` and `notice_next_at timestamptz` (send backoff). A trigger clears the notice whenever the target's status is not `needs_action`/`failed` (retry, running, published, new schedule), so a later failure notifies again, and resets `notice_attempts` / `notice_next_at` whenever the status changes. Failures that existed when the migration ran are marked notified (no email for history).

| RPC (service_role) | Behaviour |
|---|---|
| `publication_target_claim_notice(target)` | Returns `{email, firstName, language, network, status, errorCode, previewId, title}` once per terminal problem status of a **current** (not archived) target and marks it notified; `null` otherwise (not terminal, archived, already notified, backing off). The recipient is the **publication owner** (they own the connection to fix). An owner without email is closed as notified and returns `null`. |
| `publication_target_release_notice(target, status)` | The send failed transiently: while the claim still equals `status`, counts an attempt (`notice_attempts`) and clears the claim with `notice_next_at` = now + backoff **1, 5, 15, 60 minutes, then 6 hours**; returns `true`. After **8** failed attempts it gives up: the claim stays closed (notified), nothing more is sent for that status, returns `false`. Also `false` when the claim no longer matches. |
| `publication_targets_notice_due(limit)` | Ids of current targets in `needs_action`/`failed` with no matching notice, updated in the last 3 days (older problems are history) and whose `notice_next_at` is null or past. Ordered by `notice_next_at` nulls first, then `updated_at`, so a target whose sends keep failing cannot starve the others. Used by the worker sweep. |

Email: Resend, `Mocklab <noreply@mocklab.app>` (`_shared/social-publication-notice.ts`), Spanish by default, English when `userData.language` starts with `en`, Catalan with `ca`/`cat`. Subject and body name the network, the publication title (escaped, single line) and the reason in plain words with what to do, grouped from the error code (connection, account no longer authorized, permission, restriction, images, text, unknown outcome, network busy, rejected, video no longer exists (`video_missing`, `video_required`), video over the limits (`video_limits`), video processing timeout (`media_processing_timeout`), format not supported (`format_unsupported`), story image no longer available (`story_image_missing`, `story_image_invalid`), generic fallback for unknown codes), and link to `${APP_BASE_URL}/preview-projects` (`https://www.mocklab.app` when unset; connection notices link to `/settings`). Failures (missing `RESEND_API_KEY`, Resend error, exception) are logged by status or error class only and never throw.

Resend answers are classified: 2xx sent; **408, 429, 5xx, a network error or a missing `RESEND_API_KEY` are transient** (the claim is released with the backoff above); **any other 4xx is permanent** (Resend refuses this email: the claim stays closed, no retry). The sweep stops at the first transient failure and continues past a permanent one.

### Cutover-only migrations (prepared, not applied)

Applied by the cutover (T8), in this order, after n8n is stopped and `process-publication-targets` and `publish-publication` are deployed with their secrets:

1. **`20261119000300_publish_date_real_instant.sql` (S9).** Converts `projectsPreview."publishDate"` of rows in state `scheduled` or `preview` with a non-null date and **no** `publication_targets` row from "Madrid wall-clock labelled +00" to the real instant: `(publishDate at time zone 'UTC')::timestamp at time zone 'Europe/Madrid'` (winter `10:00+00` becomes `09:00Z`, summer `10:00+00` becomes `08:00Z`; a non-existent spring-forward time moves forward one hour and an ambiguous autumn time resolves to the **first** occurrence, summer time CEST, like the client and n8n: `02:30` on the last Sunday of October becomes `00:30Z`, not `01:30Z`). Rows with targets already hold a real instant (written by `publication_targets_schedule`) and `published` rows keep their historical value. `publication_targets.run_at` needs no conversion: targets are only created from a real instant, and no target exists before the cutover besides tests. **Run it once**, right after n8n is stopped and **before** the client switch is turned on. Idempotent: each converted row is recorded in `private.publish_date_conversions` with its previous value (also the rollback record); a second run converts nothing.
2. **Client switch on** (`VITE_SOCIAL_PUBLISHING_EDGE`; the switch was later removed and the client always uses the Edge pipeline).
3. **`20261119000200_publication_targets_cron.sql`.** Cron job `publication-targets-worker` every minute (`* * * * *`) calling `process-publication-targets` through `pg_net` with the Vault secret `social_worker_secret` (reused, created only if missing) and the Vault secret `publication_worker_url` (created if missing), same pattern and guards as `20261118000400`. Overlapping runs are safe (leases with `SKIP LOCKED`). Rollback: `select cron.unschedule('publication-targets-worker');`.
