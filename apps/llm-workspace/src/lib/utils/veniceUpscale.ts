type UpscalerModel = {
	id: string;
	type: 'upscale';
	owned_by?: string;
	openai?: { owned_by?: string };
};

export const isVeniceUpscaler = (value: unknown): value is UpscalerModel => {
	if (!value || typeof value !== 'object') return false;
	const model = value as UpscalerModel;
	return (
		typeof model.id === 'string' &&
		model.type === 'upscale' &&
		(model.owned_by === 'venice.ai' || model.openai?.owned_by === 'venice.ai')
	);
};

export function veniceUpscaleParams(
	model: unknown,
	controls: Record<string, Record<string, string>> = {}
): Record<string, number> {
	if (!isVeniceUpscaler(model)) return {};
	return { venice_upscale_scale: controls[model.id]?.venice_upscale_scale === '4' ? 4 : 2 };
}
