import { ExclamationTriangleIcon } from "@heroicons/react/24/outline";

export const ErrorBox = ({ message }: { message: string }) => (
  <div role="alert" className="flex items-start gap-2 rounded-2xl border border-red-800/25 bg-red-50 px-4 py-3">
    <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-red-500" aria-hidden="true" />
    <p className="min-w-0 text-sm text-red-700">{message}</p>
  </div>
);
