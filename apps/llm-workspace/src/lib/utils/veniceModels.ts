export const VENICE_MODEL_TYPES: Record<string, string> = {
	text: '文本',
	image: '文生图',
	inpaint: '图生图',
	upscale: '图片放大',
	video: '视频',
	music: '音乐与音效',
	tts: '语音合成',
	asr: '语音识别',
	embedding: '向量',
	decision: '决策'
};

export type VeniceModel = {
	id: string;
	type: string;
	provider?: string;
	owned_by?: string;
	openai?: { owned_by?: string };
	model_spec: Record<string, any>;
	tags?: { name: string }[];
	info?: { meta?: { tags?: { name: string }[] } };
};

export const isOpenAIImageModel = (value: unknown): value is VeniceModel => {
	if (!value || typeof value !== 'object') return false;
	const model = value as VeniceModel;
	return model.type === 'image' && model.provider === 'openai-image';
};

export const isVeniceModel = (value: unknown): value is VeniceModel => {
	if (!value || typeof value !== 'object') return false;
	const model = value as VeniceModel;
	return (
		!!model.model_spec &&
		typeof model.type === 'string' &&
		(model.provider === 'venice' ||
			model.owned_by === 'venice.ai' ||
			model.openai?.owned_by === 'venice.ai')
	);
};

export function veniceTags(model: unknown): string[] {
	if (!isVeniceModel(model) && !isOpenAIImageModel(model)) return [];
	return (model.info?.meta?.tags ?? model.tags ?? [])
		.map((tag) => tag.name)
		.filter((name) => typeof name === 'string' && name !== VENICE_MODEL_TYPES[model.type]);
}

export const veniceNeedsMediaUpload = (value: unknown) =>
	isVeniceModel(value) && ['video', 'music', 'asr', 'embedding'].includes(value.type);
