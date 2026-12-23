<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import type { Snippet } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { FileTreeGroup, FileTreeNode } from '#lib/utils/review_file_tree.js';

  interface Props {
    groups: FileTreeGroup[];
    viewedFiles: ReadonlySet<string>;
    /** The file that the diff list shows at the top. */
    currentPath: string;
    onSelect: (path: string) => void;
    /** Added and deleted line counts to show on the file rows. */
    lineStatsByPath?: ReadonlyMap<string, { added: number; deleted: number }>;
    fileTitle?: (path: string) => string;
    /** Extra content of a file row, before the line counts. */
    fileBadge?: Snippet<[string]>;
  }

  let {
    groups,
    viewedFiles,
    currentPath,
    onSelect,
    lineStatsByPath,
    fileTitle = (path) => path,
    fileBadge,
  }: Props = $props();

  /** Indent for each level of the tree. */
  const INDENT_REM = 0.375;
  /** Width of a directory's chevron and gap, so that file names line up with directory names. */
  const CHEVRON_REM = 1.125;

  /** Closed directories, as `category:path`. */
  const collapsedTreeDirs = new SvelteSet<string>();

  function toggleTreeDir(key: string): void {
    if (collapsedTreeDirs.has(key)) collapsedTreeDirs.delete(key);
    else collapsedTreeDirs.add(key);
  }
</script>

{#snippet fileTreeNodes(nodes: FileTreeNode[], category: string, depth: number)}
  {#each nodes as node (node.path)}
    {@const indent = 0.5 + depth * INDENT_REM}
    {#if node.kind === 'dir'}
      {@const key = `${category}:${node.path}`}
      {@const collapsed = collapsedTreeDirs.has(key)}
      <li>
        <button
          type="button"
          style="padding-left: {indent}rem"
          class="flex w-full items-center gap-1 rounded py-0.5 pr-2 text-left text-sm text-muted-foreground hover:bg-muted/60 hover:text-foreground"
          aria-expanded={!collapsed}
          onclick={() => toggleTreeDir(key)}
          title={node.path}
        >
          {#if collapsed}
            <ChevronRight class="size-3.5 shrink-0" />
          {:else}
            <ChevronDown class="size-3.5 shrink-0" />
          {/if}
          <span class="min-w-0 truncate">{node.name}/</span>
        </button>
        {#if !collapsed}
          <ul>
            {@render fileTreeNodes(node.children, category, depth + 1)}
          </ul>
        {/if}
      </li>
    {:else}
      {@const viewed = viewedFiles.has(node.path)}
      {@const stats = lineStatsByPath?.get(node.path)}
      <li>
        <button
          type="button"
          data-tree-file-path={node.path}
          style="padding-left: {indent + CHEVRON_REM}rem"
          class="flex w-full items-center gap-1.5 rounded py-0.5 pr-2 text-left text-sm transition-colors {currentPath ===
          node.path
            ? 'bg-muted font-medium text-foreground'
            : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'}"
          aria-current={currentPath === node.path ? 'true' : undefined}
          title={fileTitle(node.path)}
          onclick={() => onSelect(node.path)}
        >
          <span
            class="min-w-0 flex-1 truncate font-mono text-xs {viewed
              ? 'line-through opacity-60'
              : ''}">{node.name}</span
          >
          {@render fileBadge?.(node.path)}
          {#if stats && stats.added + stats.deleted > 0}
            <!-- The tree is narrow, so a side without changes does not show. -->
            <span class="flex shrink-0 gap-1 font-mono text-[10px] font-normal tabular-nums">
              {#if stats.added > 0}
                <span class="text-emerald-600 dark:text-emerald-400">+{stats.added}</span>
              {/if}
              {#if stats.deleted > 0}
                <span class="text-red-600 dark:text-red-400">-{stats.deleted}</span>
              {/if}
            </span>
          {/if}
        </button>
      </li>
    {/if}
  {/each}
{/snippet}

{#each groups as group (group.category)}
  {@const viewedInGroup = group.paths.filter((path) => viewedFiles.has(path)).length}
  <div class="mb-2">
    <div
      class="flex items-baseline justify-between px-2 pt-1 pb-0.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase"
    >
      <span>{group.label}</span>
      <span class="font-normal normal-case" title="Files viewed"
        >{viewedInGroup}/{group.paths.length}</span
      >
    </div>
    <ul class="space-y-px">
      {@render fileTreeNodes(group.nodes, group.category, 0)}
    </ul>
  </div>
{/each}
