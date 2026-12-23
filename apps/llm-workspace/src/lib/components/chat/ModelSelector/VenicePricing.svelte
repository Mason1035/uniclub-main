<script lang="ts">
	import { venicePricing } from '$lib/utils/venicePricing';

	export let model;
	export let id: string;
	$: pricing = venicePricing(model);
</script>

{#if pricing}
	<div {id} class="space-y-1 text-[0.6875rem] leading-4">
		<dl class="grid grid-cols-3 gap-2">
			{#each [{ label: '输入', value: pricing.input }, { label: '输出', value: pricing.output }, { label: '缓存命中', value: pricing.cache }] as quote}
				<div class="min-w-0">
					<dt class="text-gray-500 dark:text-gray-400">{quote.label}</dt>
					<dd
						class="truncate font-medium tabular-nums text-gray-700 dark:text-gray-200"
						title={quote.value}
					>
						{quote.value}
					</dd>
				</div>
			{/each}
		</dl>
		<div class="flex min-w-0 gap-2 text-gray-500 dark:text-gray-400">
			<span class="shrink-0">{pricing.unit}</span>
			{#if pricing.notes.length}
				<span class="truncate" title={pricing.notes.join('\n')}>{pricing.notes.join('；')}</span>
			{/if}
		</div>
	</div>
{/if}
