import React from "react";
import { Menu, MenuButton, MenuItem, MenuItems } from "@headlessui/react";
import { EllipsisVerticalIcon, LockClosedIcon } from "@heroicons/react/24/outline";

interface ActionMenuProps {
  /** Accessible label for the trigger button. */
  label: string;
  children: React.ReactNode;
}

/**
 * Contextual "⋮" menu. Headless UI handles open state, outside-click and Escape
 * closing, keyboard navigation and floating placement.
 */
export const ActionMenu: React.FC<ActionMenuProps> = ({ label, children }) => (
  <Menu>
    <MenuButton
      type="button"
      aria-label={label}
      className="flex size-11 shrink-0 items-center justify-center rounded-full border border-[#010000]/25 text-[#010000] hover:bg-[#FBEA71] data-open:bg-[#FBEA71] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#010000]"
    >
      <EllipsisVerticalIcon className="size-5" aria-hidden="true" />
    </MenuButton>
    <MenuItems
      anchor="bottom end"
      portal
      className="z-50 max-h-[calc(100dvh-1rem)] w-60 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-2xl border border-[#010000]/25 bg-[#d8e4d6] px-1 py-2 font-['Hanken_Grotesk',system-ui,sans-serif] text-[#010000] shadow-lg [--anchor-gap:4px] [--anchor-padding:8px] focus:outline-none"
    >
      {children}
    </MenuItems>
  </Menu>
);

interface ActionMenuItemProps {
  onClick: () => void;
  children: React.ReactNode;
  disabled?: boolean;
  /** Shows a lock icon, used for actions restricted by subscription. */
  locked?: boolean;
  tone?: "default" | "danger";
  title?: string;
}

const itemBaseClassName =
  "flex min-h-11 w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm disabled:cursor-not-allowed disabled:opacity-40";

const itemToneClassName: Record<NonNullable<ActionMenuItemProps["tone"]>, string> = {
  default: "data-focus:bg-[#FBEA71]",
  danger: "text-red-900 data-focus:bg-red-900/5",
};

export const ActionMenuItem: React.FC<ActionMenuItemProps> = ({
  onClick,
  children,
  disabled = false,
  locked = false,
  tone = "default",
  title,
}) => (
  <MenuItem disabled={disabled}>
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`${itemBaseClassName} ${itemToneClassName[tone]}`}
    >
      {locked && <LockClosedIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
      {children}
    </button>
  </MenuItem>
);
