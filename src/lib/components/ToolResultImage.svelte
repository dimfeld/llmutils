<script lang="ts">
  import type { ToolResultImage } from '$common/tool_result_images.js';

  let { image, alt }: { image: ToolResultImage; alt: string } = $props();

  let failed = $state(false);

  /** Browsers block top-level navigation to `data:` URLs, so open the image as a blob. */
  function openFullSize(): void {
    const bytes = Uint8Array.from(atob(image.data), (char) => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: image.mimeType }));
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
</script>

{#if failed}
  <div class="mt-1 text-muted-foreground">The image cannot be shown.</div>
{:else}
  <button
    type="button"
    class="mt-1 block max-w-full cursor-zoom-in"
    title="Open the full-size image"
    onclick={openFullSize}
  >
    <img
      src={`data:${image.mimeType};base64,${image.data}`}
      {alt}
      class="max-h-[32rem] max-w-full rounded border border-border bg-muted/40 object-contain"
      onerror={() => (failed = true)}
    />
  </button>
{/if}
