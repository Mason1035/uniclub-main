<script lang="ts">
	import { createEventDispatcher } from 'svelte';
	import { models, settings } from '$lib/stores';
	import { updateUserSettings } from '$lib/apis/users';
	import { WEBUI_BASE_URL } from '$lib/constants';
	import { hasMediaControls, mediaFields, mediaOptions } from '$lib/utils/veniceMedia';
	import { isVeniceModel } from '$lib/utils/veniceModels';
	import { toast } from 'svelte-sonner';

	export let selectedModels: string[] = [];
	export let files: any[] = [];
	export let prompt = '';
	export let disabled = false;
	const dispatch = createEventDispatcher();
	let saving = false;
	let quoting = false;
	let quote: number | null = null;
	let quotedOptions = '';
	let advanced = '';
	let advancedError = '';
	let quoteDuration = 60;
	$: candidate =
		selectedModels.length === 1
			? $models.find((model) => model.id === selectedModels[0])
			: undefined;
	$: model = isVeniceModel(candidate) && hasMediaControls(candidate) ? candidate : null;
	$: controls = $settings?.params?.model_controls ?? {};
	$: fields = mediaFields(model);
	$: options = mediaOptions(model, controls);
	$: signature = JSON.stringify([
		model?.id,
		options,
		prompt,
		files.map((file) => file.id),
		model?.model_spec.voice_changer ? quoteDuration : null
	]);
	$: if (signature !== quotedOptions) quote = null;
	$: advanced = JSON.stringify(options, null, 2);
	$: inputClass =
		'min-w-0 rounded-lg border border-gray-200 bg-white px-2 py-1 text-xs text-gray-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-400 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100';

	const save = async (next: Record<string, any>) => {
		if (!model) return;
		const previous = controls;
		const params = {
			...$settings.params,
			model_controls: {
				...controls,
				[model.id]: { ...controls[model.id], venice_options: JSON.stringify(next) }
			}
		};
		settings.set({ ...$settings, params });
		saving = true;
		try {
			if (!(await updateUserSettings(localStorage.llmToken, { ui: { params } })))
				throw new Error('模型参数保存失败。');
		} catch (error) {
			settings.set({ ...$settings, params: { ...$settings.params, model_controls: previous } });
			toast.error(String(error));
		} finally {
			saving = false;
		}
	};
	const setField = (key: string, value: any) => {
		const next = { ...options };
		if (value === '' || value === undefined) delete next[key];
		else next[key] = value;
		save(next);
	};
	const saveAdvanced = () => {
		try {
			const next = JSON.parse(advanced);
			if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error();
			advancedError = '';
			save(next);
		} catch {
			advancedError = 'JSON 无效，未保存；发送时会使用上次有效参数。';
		}
	};
	const getQuote = async () => {
		if (!model) return;
		quoting = true;
		const requestedModel = model;
		const requestedSignature = signature;
		try {
			const response = await fetch(`${WEBUI_BASE_URL}/openai/venice/quote`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Authorization: `Bearer ${localStorage.llmToken}`
				},
				body: JSON.stringify({
					model: model.id,
					prompt,
					files,
					venice_options: {
						...options,
						...(model.model_spec.voice_changer ? { duration_seconds: quoteDuration } : {})
					}
				})
			});
			const result = await response.json();
			if (!response.ok)
				throw new Error(typeof result.detail === 'string' ? result.detail : '报价查询失败。');
			if (signature === requestedSignature) {
				quote = result.quote;
				quotedOptions = signature;
			}
			const specification = [
				'上次查询',
				options.duration,
				options.resolution,
				options.aspect_ratio,
				options.duration_seconds ? `${options.duration_seconds} 秒` : ''
			]
				.filter(Boolean)
				.join(' · ');
			models.update((items) =>
				items.map((item) =>
					item.id === requestedModel.id
						? {
								...item,
								model_spec: {
									...requestedModel.model_spec,
									pricing: {
										...requestedModel.model_spec.pricing,
										quoted: { usd: result.quote, specification }
									}
								}
							}
						: item
				)
			);
		} catch (error) {
			toast.error(String(error));
		} finally {
			quoting = false;
		}
	};
</script>

{#if model}
	<div
		class="mx-3 mb-2 space-y-2 border-t border-gray-200/60 pt-2 text-xs text-gray-600 dark:border-gray-700/50 dark:text-gray-300"
	>
		<div class="flex flex-wrap items-end gap-2">
			{#each fields as field (field.key)}
				<label class:!w-full={field.type === 'textarea'} class="flex min-w-0 flex-col gap-1">
					{#if field.type !== 'checkbox'}<span>{field.label}</span>{/if}
					{#if field.type === 'select'}
						<select
							class={inputClass}
							value={String(options[field.key] ?? '')}
							disabled={disabled || saving}
							on:change={(event) => setField(field.key, event.currentTarget.value)}
						>
							{#each field.options ?? [] as value}<option {value}>{value}</option>{/each}
						</select>
					{:else if field.type === 'checkbox'}
						<span class="flex min-h-7 items-center gap-1.5"
							><input
								type="checkbox"
								checked={!!options[field.key]}
								disabled={disabled || saving}
								on:change={(event) => setField(field.key, event.currentTarget.checked)}
							/>{field.label}</span
						>
					{:else if field.type === 'textarea'}
						<textarea
							rows="2"
							class={inputClass}
							value={options[field.key] ?? ''}
							disabled={disabled || saving}
							on:change={(event) => setField(field.key, event.currentTarget.value)}
						/>
					{:else if field.type === 'number'}
						<input
							type="number"
							class={inputClass + ' w-24'}
							min={field.min}
							max={field.max}
							step={field.step}
							value={options[field.key] ?? ''}
							disabled={disabled || saving}
							on:change={(event) =>
								setField(
									field.key,
									event.currentTarget.value === '' ? undefined : Number(event.currentTarget.value)
								)}
						/>
					{:else}
						<input
							type="text"
							class={inputClass + ' w-36'}
							value={options[field.key] ?? ''}
							disabled={disabled || saving}
							on:change={(event) => setField(field.key, event.currentTarget.value)}
						/>
					{/if}
				</label>
			{/each}
		</div>
		{#if ['video', 'music', 'asr'].includes(model.type)}
			<p class="text-gray-500 dark:text-gray-400">
				{model.type === 'asr'
					? '上传音频或视频后可直接发送，结果为识别文本。'
					: model.type === 'video'
						? '通过 + 上传图片、音频或视频素材；请按所选模型的用途添加输入。'
						: model.model_spec.voice_changer
							? '上传原始音频，选择目标音色后发送。'
							: '输入音乐、声音或朗读描述后发送。'}
			</p>
		{/if}
		{#if ['video', 'music'].includes(model.type)}
			<div class="flex flex-wrap items-center gap-2">
				{#if model.model_spec.voice_changer}
					<label class="flex items-center gap-1"
						>预估输入秒数<input
							aria-label="变声报价预估秒数"
							type="number"
							min="1"
							max="300"
							bind:value={quoteDuration}
							class={inputClass + ' w-20'}
						/></label
					>
				{/if}
				<button
					type="button"
					class="rounded-lg border border-gray-200 px-2 py-1 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:hover:bg-gray-800"
					disabled={disabled || quoting || saving}
					on:click={getQuote}>{quoting ? '查询中…' : '查询当前规格报价'}</button
				>
				{#if quote !== null}<span class="tabular-nums"
						>预计 ${quote.toLocaleString('en-US', { maximumFractionDigits: 8 })} USD</span
					>{/if}
				<button
					type="button"
					class="rounded-lg px-2 py-1 text-gray-500 hover:bg-gray-50 disabled:opacity-50 dark:text-gray-400 dark:hover:bg-gray-800"
					disabled={disabled || saving}
					on:click={() => dispatch('resume')}>取回上次任务</button
				>
			</div>
		{/if}
		{#if model.type === 'video' && model.id.includes('seedance') && model.model_spec.constraints?.model_type !== 'text-to-video'}
			<details>
				<summary class="cursor-pointer text-gray-500 dark:text-gray-400"
					>Seedance 素材授权（上游要求时填写）</summary
				>
				<a
					class="my-1 block underline"
					href="https://docs.venice.ai/guides/media/seedance-face-consent"
					target="_blank"
					rel="noreferrer">阅读官方授权说明</a
				>
				{#each [['confirmed_terms_and_privacy', '我已阅读并同意 Venice 服务条款与隐私政策。'], ['confirmed_legal_right', '我拥有所有上传素材的使用权，涉及真人时已取得所有人的合法明确授权。'], ['confirmed_screening_acknowledged', '我知晓素材仍须经过上游内容规则筛查。']] as [key, label]}
					<label class="my-1 flex items-start gap-2"
						><input
							type="checkbox"
							class="mt-0.5"
							checked={options.consents?.seedance?.[key] === true}
							disabled={disabled || saving}
							on:change={(event) =>
								setField('consents', {
									...options.consents,
									seedance: { ...options.consents?.seedance, [key]: event.currentTarget.checked }
								})}
						/>{label}</label
					>
				{/each}
			</details>
		{/if}
		<details>
			<summary class="cursor-pointer text-gray-500 dark:text-gray-400">高级参数（JSON）</summary>
			<p class="my-1 text-gray-500 dark:text-gray-400">
				可填写官方模型参数。素材可写为 @image1、@audio1、@video1，按本次上传顺序引用。
			</p>
			<textarea
				aria-label="Venice 高级模型参数"
				rows="4"
				class={inputClass + ' w-full font-mono'}
				bind:value={advanced}
				disabled={disabled || saving}
				on:change={saveAdvanced}
			/>
			{#if advancedError}<p role="alert" class="text-red-500">{advancedError}</p>{/if}
		</details>
	</div>
{/if}
