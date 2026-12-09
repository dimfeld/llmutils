<script lang="ts">
  import { getIssueLinkLabel, type IssueLink } from '$lib/utils/issue_links.js';

  let {
    links,
    class: className,
  }: {
    links: IssueLink[];
    /** Classes for each link. */
    class: string;
  } = $props();
</script>

{#each links as link (link.url)}
  <a
    href={link.url}
    target="_blank"
    rel="noopener noreferrer"
    class={className}
    title={`Open the issue in a browser: ${link.url}`}
    aria-label={link.identifier ? `Open issue ${link.identifier}` : 'Open the linked issue'}
  >
    {getIssueLinkLabel(link)}
  </a>
{/each}
