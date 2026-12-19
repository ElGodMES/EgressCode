import { resolveEventKeys } from "@egresscode/shared/keybindingMatching";
import { msg } from "gt-react";
import { type KeyboardEvent } from "react";
import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import { m } from "~/i18n/messages";
import { cn, isMacPlatform } from "~/lib/utils";
import { Button } from "./ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./ui/input-group";

interface TerminalFindBarProps {
  readonly open: boolean;
  readonly query: string;
  readonly matchCount: number;
  readonly activeIndex: number;
  readonly focusRequestId: number;
  readonly onQueryChange: (query: string) => void;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly onClose: () => void;
}

function isTerminalFindShortcutKey(event: KeyboardEvent<HTMLInputElement>): boolean {
  const keys = resolveEventKeys(event.nativeEvent);
  if (!keys.has("f") || event.altKey || event.shiftKey) return false;
  return isMacPlatform(navigator.platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

function focusFindInput(node: HTMLInputElement | null): void {
  node?.focus();
  node?.select();
}

export function TerminalFindBar(props: TerminalFindBarProps) {
  if (!props.open) return null;

  const hasQuery = props.query.length > 0;
  const noResults = hasQuery && props.matchCount === 0;
  const countLabel = hasQuery
    ? `${props.matchCount === 0 ? 0 : props.activeIndex + 1}/${props.matchCount}`
    : "";
  const navigationDisabled = props.matchCount === 0;

  const handleRegionKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (isTerminalFindShortcutKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.focus();
      event.currentTarget.select();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) props.onPrevious();
      else props.onNext();
    }
  };

  return (
    <div
      data-terminal-find-bar
      className="absolute top-2 right-2 z-30 w-[min(20rem,calc(100%-1rem))]"
      onKeyDown={handleRegionKeyDown}
    >
      <InputGroup
        variant="popover"
        size="lg"
        onContextMenu={(event) => event.stopPropagation()}
        role="search"
        aria-label={m(msg("Find in terminal"))}
        className="w-full"
      >
        <InputGroupInput
          key={props.focusRequestId}
          ref={focusFindInput}
          type="search"
          size="sm"
          value={props.query}
          aria-label={m(msg("Find in terminal"))}
          placeholder={m(msg("Find in terminal"))}
          maxLength={200}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => props.onQueryChange(event.target.value)}
          onKeyDown={handleKeyDown}
        />
        <InputGroupAddon align="inline-end" inset="pill">
          <span
            aria-live="polite"
            className={cn(
              "min-w-10 text-center text-xs tabular-nums",
              noResults ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {countLabel}
          </span>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={m(msg("Previous match"))}
            disabled={navigationDisabled}
            onClick={props.onPrevious}
          >
            <ChevronUpIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={m(msg("Next match"))}
            disabled={navigationDisabled}
            onClick={props.onNext}
          >
            <ChevronDownIcon />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={m(msg("Close find"))}
            onClick={props.onClose}
          >
            <XIcon />
          </Button>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}
