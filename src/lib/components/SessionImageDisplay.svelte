<script lang="ts">
  import type { StructuredMessagePayload } from '#lib/types/session.js';
  import { getSessionImageUrl } from '#lib/utils/message_formatting.js';
  import MarkdownContent from './MarkdownContent.svelte';

  let {
    message,
    connectionId,
    projectId = null,
  }: {
    message: Extract<StructuredMessagePayload, { type: 'show_image' }>;
    /** The session that showed the image. */
    connectionId?: string;
    /** The project of the session, for links to plan files in the caption. */
    projectId?: number | null;
  } = $props();

  let failed = $state(false);
  let imageUrl = $derived(getSessionImageUrl(message.imageId, connectionId));
  let fileName = $derived(message.sourcePath.split('/').at(-1) ?? message.sourcePath);
</script>

<figure class="mt-1 inline-block max-w-full align-top">
  {#if message.caption}
    <figcaption class="mb-1">
      <MarkdownContent
        content={message.caption}
        openExternalLinksInNewTab
        planLinkProjectId={projectId}
      />
    </figcaption>
  {/if}
  {#if failed}
    <div class="rounded border border-border px-2 py-1 text-xs text-muted-foreground">
      The image is no longer available: {message.sourcePath}
    </div>
  {:else}
    <a href={imageUrl} target="_blank" rel="noopener" title="Open the full-size image">
      <img
        src={imageUrl}
        alt={message.caption ?? fileName}
        loading="lazy"
        class="max-h-[32rem] max-w-full rounded border border-border bg-muted/40 object-contain"
        onerror={() => (failed = true)}
      />
    </a>
  {/if}
  <div class="mt-0.5 text-xs text-muted-foreground" title={message.sourcePath}>{fileName}</div>
</figure>
