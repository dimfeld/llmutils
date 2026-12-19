<script lang="ts">
  import Self from './ScheduledTaskDataView.svelte';

  /**
   * Shows the custom data of a run as text. An object has labelled fields, and a list of objects with
   * the same fields is a table. Other values show as JSON, but a text has no quotation marks.
   */
  let { value }: { value: unknown } = $props();

  function isObject(candidate: unknown): candidate is Record<string, unknown> {
    return typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate);
  }

  /** The columns of the table, or null when the value is not a list of equal objects. */
  function getColumns(candidate: unknown): string[] | null {
    if (!Array.isArray(candidate) || !candidate.every(isObject)) return null;
    const columns = Object.keys(candidate[0] ?? {});
    const isEqual = candidate.every(
      (row) =>
        Object.keys(row).length === columns.length &&
        columns.every((column) => Object.hasOwn(row, column))
    );
    return columns.length > 0 && isEqual ? columns : null;
  }

  let columns = $derived(getColumns(value));
</script>

{#if columns}
  <div class="max-w-full overflow-x-auto">
    <table class="text-left text-sm">
      <thead>
        <tr class="border-b border-border">
          {#each columns as column (column)}
            <th scope="col" class="px-2 py-1 text-xs font-medium text-muted-foreground">{column}</th
            >
          {/each}
        </tr>
      </thead>
      <tbody>
        {#each value as Record<string, unknown>[] as row}
          <tr class="border-b border-border last:border-b-0">
            {#each columns as column (column)}
              <td class="px-2 py-1 align-top"><Self value={row[column]} /></td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
{:else if isObject(value) && Object.keys(value).length > 0}
  <dl class="flex flex-col gap-2 text-sm">
    {#each Object.entries(value) as [key, item] (key)}
      <div>
        <dt class="text-xs font-medium text-muted-foreground">{key}</dt>
        <dd class={['min-w-0', typeof item === 'object' && item !== null && 'mt-1 ml-3']}>
          <Self value={item} />
        </dd>
      </div>
    {/each}
  </dl>
{:else if typeof value === 'string' && value !== ''}
  <span class="text-sm wrap-break-word whitespace-pre-wrap">{value}</span>
{:else}
  <pre
    class={[
      'wrap-break-word whitespace-pre-wrap',
      typeof value === 'object' && value !== null ? 'font-mono text-xs' : 'font-sans text-sm',
    ]}>{JSON.stringify(value, null, 2)}</pre>
{/if}
