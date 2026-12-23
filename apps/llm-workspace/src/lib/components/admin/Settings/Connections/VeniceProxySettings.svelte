<script lang="ts">
	import { onMount } from 'svelte';
	import { toast } from 'svelte-sonner';
	import { OPENAI_API_BASE_URL } from '$lib/constants';
	import { getErrorMessage } from '$lib/apis/openai';
	import AdminSettingSection from '../AdminSettingSection.svelte';

	type ProxyState = {
		enabled: boolean;
		running: boolean;
		imported: boolean;
		selected: string;
		nodes: string[];
	};

	let state: ProxyState | null = null;
	let selected = '';
	let busy = false;
	let loadError = '';

	const request = async (path: string, body?: unknown) => {
		const response = await fetch(`${OPENAI_API_BASE_URL}/venice/proxy${path}`, {
			method: body === undefined ? 'GET' : 'POST',
			headers: {
				Authorization: `Bearer ${localStorage.llmToken}`,
				'Content-Type': 'application/json'
			},
			...(body !== undefined && { body: JSON.stringify(body) })
		});
		const result = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(getErrorMessage(result, '请求失败，请重试。'));
		return result;
	};

	const load = async () => {
		try {
			state = await request('');
			selected = state?.selected ?? '';
			loadError = '';
		} catch (error) {
			loadError = error instanceof Error ? error.message : '无法读取代理设置。';
		}
	};

	const run = async (action: () => Promise<void>) => {
		busy = true;
		try {
			await action();
		} catch (error) {
			toast.error(error instanceof Error ? error.message : '操作失败，请重试。');
		} finally {
			busy = false;
		}
	};

	const importNodes = () => run(async () => {
		state = await request('/import', {});
		selected = state?.selected ?? '';
		toast.success(`已导入 ${state?.nodes.length ?? 0} 个节点。`);
	});

	const configure = (enabled: boolean) => run(async () => {
		state = await request('/configure', { enabled, selected });
		selected = state?.selected ?? '';
		toast.success(enabled ? '网站代理已启用。' : '网站代理已关闭。');
	});

	const test = () => run(async () => {
		await request('/test', {});
		toast.success('代理已成功连接 Venice。');
	});

	onMount(load);
</script>

<AdminSettingSection title="Venice 代理" first className="mb-6">
	<p class="text-xs leading-5 text-gray-500 dark:text-gray-400">
		网站会自行运行代理内核，不需要打开 Clash。代理用于 Venice 请求和生成媒体的下载。
	</p>
	{#if loadError}
		<p role="alert" class="text-xs text-red-600 dark:text-red-400">{loadError}</p>
		<button type="button" class="w-fit text-xs underline" on:click={load}>重试</button>
	{:else if state}
		<p class="text-xs text-gray-500 dark:text-gray-400" aria-live="polite">
			{state.enabled ? (state.running ? '代理已启用' : '代理已启用，将在请求时启动') : '代理未启用'}
			{#if state.imported} · 已导入 {state.nodes.length} 个节点{/if}
		</p>
		{#if state.imported}
			<label for="venice-proxy-node" class="text-xs text-gray-600 dark:text-gray-400">代理节点</label>
			<select
				id="venice-proxy-node"
				bind:value={selected}
				disabled={busy}
				class="w-full rounded-lg border border-gray-200 bg-transparent px-3 py-2 text-xs outline-hidden focus:border-gray-400 disabled:opacity-50 dark:border-gray-700 dark:text-gray-100"
			>
				{#each state.nodes as node (node)}
					<option value={node}>{node}</option>
				{/each}
			</select>
		{/if}
		<div class="flex flex-wrap gap-2">
			<button type="button" disabled={busy || state.enabled} on:click={importNodes}
				class="rounded-lg border border-gray-200 px-3 py-1.5 text-xs hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800">
				{state.imported ? '重新导入 Clash 节点' : '导入 Clash 节点'}
			</button>
			{#if state.imported}
				<button type="button" disabled={busy || !selected} on:click={() => configure(true)}
					class="rounded-lg bg-gray-900 px-3 py-1.5 text-xs text-white hover:bg-black disabled:opacity-50 dark:bg-gray-100 dark:text-gray-900">
					{state.enabled ? '应用所选节点' : '启用代理'}
				</button>
				{#if state.enabled}
					<button type="button" disabled={busy} on:click={test}
						class="rounded-lg border border-gray-200 px-3 py-1.5 text-xs hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800">测试连接</button>
					<button type="button" disabled={busy} on:click={() => configure(false)}
						class="rounded-lg border border-gray-200 px-3 py-1.5 text-xs hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800">关闭代理</button>
				{/if}
			{/if}
		</div>
		{#if state.enabled && selected !== state.selected}
			<p class="text-xs text-gray-500 dark:text-gray-400">点击“应用所选节点”后切换线路。</p>
		{/if}
		<p class="text-xs text-gray-400 dark:text-gray-500">节点配置保存在本机；重新导入前请先关闭代理。</p>
	{/if}
</AdminSettingSection>
