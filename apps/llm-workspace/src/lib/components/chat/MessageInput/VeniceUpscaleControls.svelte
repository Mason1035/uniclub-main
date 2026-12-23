<script lang="ts">
	import { models, settings } from '$lib/stores';
	import { updateUserSettings } from '$lib/apis/users';
	import { isVeniceUpscaler, veniceUpscaleParams } from '$lib/utils/veniceUpscale';
	import { toast } from 'svelte-sonner';

	export let selectedModels: string[] = [];
	export let disabled = false;
	let saving = false;
	$: selected =
		selectedModels.length === 1
			? $models.find((model) => model.id === selectedModels[0])
			: undefined;
	$: upscaler = isVeniceUpscaler(selected) ? selected : null;
	$: controls = $settings?.params?.model_controls ?? {};
	$: scale = String(veniceUpscaleParams(upscaler, controls).venice_upscale_scale ?? 2);

	const selectScale = async (value: string) => {
		if (!upscaler || !['2', '4'].includes(value)) return;
		const previous = controls;
		const params = {
			...$settings.params,
			model_controls: {
				...controls,
				[upscaler.id]: { ...controls[upscaler.id], venice_upscale_scale: value }
			}
		};
		settings.set({ ...$settings, params });
		saving = true;
		try {
			if (!(await updateUserSettings(localStorage.llmToken, { ui: { params } }))) {
				throw new Error('未能保存分辨率选项，请重试。');
			}
		} catch (error) {
			settings.set({ ...$settings, params: { ...$settings.params, model_controls: previous } });
			toast.error(String(error));
		} finally {
			saving = false;
		}
	};
</script>

{#if upscaler}
	<div
		class="mx-3 mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-gray-200/60 pt-2 dark:border-gray-700/50"
	>
		<label class="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
			<span>分辨率</span>
			<select
				aria-label="Upscaler 放大分辨率"
				class="rounded-lg border border-gray-200 bg-white px-2 py-1 text-xs text-gray-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-400 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
				value={scale}
				disabled={disabled || saving}
				on:change={(event) => selectScale(event.currentTarget.value)}
			>
				<option value="2">原图 ×2</option>
				<option value="4">原图 ×4</option>
			</select>
		</label>
		<span
			class="text-xs text-gray-500 dark:text-gray-400"
			title="最大输出 16,777,216 像素；4 倍可能由 Venice 自动降低倍率以适应上限。"
		>
			保持原图比例
		</span>
	</div>
{/if}
