<script lang="ts">
  import { getRecentDirectories, listHostDirectories } from '#lib/remote/chat_launch.remote.js';
  import { Input } from '#lib/components/ui/input/index.js';

  let {
    hostId,
    value = $bindable(''),
    id = undefined,
  }: {
    /** The host whose directories to suggest. Null is the server host. */
    hostId: string | null;
    value?: string;
    id?: string;
  } = $props();

  const DEBOUNCE_MS = 150;
  const listboxId = `directory-suggestions-${Math.random().toString(36).slice(2)}`;

  interface Listing {
    /** The text that the listing was requested for: the parent part and the first segment letter. */
    key: string;
    /** The resolved parent directory, with a trailing slash. */
    parent: string;
    entries: string[];
  }

  interface Suggestion {
    label: string;
    path: string;
  }

  // These reset when the host changes, so that no suggestion of the old host shows.
  let recent = $derived.by((): string[] | null => {
    void hostId;
    return null;
  });
  let listing = $derived.by((): Listing | null => {
    void hostId;
    return null;
  });
  let open = $state(false);
  let selectedIndex = $state(0);
  let requestCounter = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * The parent part (up to and including the last `/`) and the first letter of the segment. The
   * first letter narrows the listing, which has a size limit, and decides if dot-directories show.
   */
  function listingKey(text: string): string {
    const slash = text.lastIndexOf('/');
    if (slash < 0) return text === '~' ? '~/' : '';
    return text.slice(0, slash + 2);
  }

  function segmentOf(text: string): string {
    return text.slice(text.lastIndexOf('/') + 1);
  }

  let suggestions = $derived.by((): Suggestion[] => {
    if (value.trim() === '') {
      return (recent ?? []).map((path) => ({ label: path, path }));
    }
    if (!listing || listing.key !== listingKey(value)) return [];
    const segment = segmentOf(value);
    const parent = listing.parent;
    return listing.entries
      .filter((name) => name.startsWith(segment))
      .map((name) => ({ label: name, path: `${parent}${name}/` }));
  });
  let showList = $derived(open && suggestions.length > 0);

  async function loadRecent(): Promise<void> {
    if (recent !== null) return;
    const requestedHost = hostId;
    const paths = await getRecentDirectories({ hostId: requestedHost }).catch(() => []);
    if (requestedHost === hostId) recent = paths;
  }

  async function loadListing(key: string): Promise<void> {
    const requestedHost = hostId;
    const request = ++requestCounter;
    const result = await listHostDirectories({ hostId: requestedHost, input: key }).catch(
      () => null
    );
    // Ignore an answer for an older text or for a different host.
    if (request !== requestCounter || requestedHost !== hostId) return;
    listing =
      result && result.parent !== null
        ? { key, parent: result.parent, entries: result.entries }
        : null;
  }

  /** Request a new listing when the parent part changed. */
  function refresh(immediate: boolean): void {
    clearTimeout(debounceTimer);
    if (value.trim() === '') {
      void loadRecent();
      return;
    }
    const key = listingKey(value);
    if (!key || listing?.key === key) return;
    if (immediate) {
      void loadListing(key);
    } else {
      debounceTimer = setTimeout(() => void loadListing(key), DEBOUNCE_MS);
    }
  }

  function complete(suggestion: Suggestion): void {
    value = suggestion.path;
    selectedIndex = 0;
    refresh(true);
  }

  function handleInput(): void {
    open = true;
    selectedIndex = 0;
    refresh(false);
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!showList) return;
    switch (event.key) {
      case 'ArrowDown':
        selectedIndex = (selectedIndex + 1) % suggestions.length;
        break;
      case 'ArrowUp':
        selectedIndex = (selectedIndex - 1 + suggestions.length) % suggestions.length;
        break;
      case 'Tab':
      case 'Enter':
        if (event.shiftKey) return;
        complete(suggestions[Math.min(selectedIndex, suggestions.length - 1)]);
        break;
      case 'Escape':
        // Close only the list, not the dialog around the field.
        event.stopPropagation();
        open = false;
        break;
      default:
        return;
    }
    event.preventDefault();
  }
</script>

<div class="relative">
  <Input
    {id}
    bind:value
    aria-label="Directory"
    placeholder="Directory on the host, for example ~/notes"
    autocomplete="off"
    spellcheck={false}
    role="combobox"
    aria-expanded={showList}
    aria-controls={listboxId}
    aria-autocomplete="list"
    class="font-mono text-sm"
    onfocus={() => {
      open = true;
      refresh(true);
    }}
    onblur={() => (open = false)}
    oninput={handleInput}
    onkeydown={handleKeydown}
  />
  {#if showList}
    <ul
      id={listboxId}
      role="listbox"
      aria-label={value.trim() === '' ? 'Recent directories' : 'Matching directories'}
      class="absolute top-full right-0 left-0 z-50 mt-1 max-h-56 overflow-y-auto rounded-md border border-border bg-popover py-1 text-sm shadow-md"
    >
      {#each suggestions as suggestion, index (suggestion.path)}
        <li
          role="option"
          aria-selected={index === selectedIndex}
          class={[
            'cursor-pointer truncate px-2 py-1 font-mono',
            index === selectedIndex ? 'bg-accent text-accent-foreground' : 'text-foreground',
          ]}
          title={suggestion.path}
          onmousedown={(event) => {
            // Keep the focus in the field.
            event.preventDefault();
            complete(suggestion);
          }}
        >
          {suggestion.label}
        </li>
      {/each}
    </ul>
  {/if}
</div>
