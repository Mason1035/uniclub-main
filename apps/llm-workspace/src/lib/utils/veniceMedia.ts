import { isVeniceModel } from './veniceModels';

export type MediaField = {
	key: string;
	label: string;
	type: 'select' | 'text' | 'number' | 'checkbox' | 'textarea';
	options?: string[];
	default?: string | number | boolean;
	min?: number;
	max?: number;
	step?: number;
};
const MEDIA_TYPES = ['video', 'music', 'tts', 'asr', 'embedding', 'decision'];
const resolutionRank = (value: string) => (parseFloat(value) || 1) * (/k/i.test(value) ? 1000 : 1);

export function mediaFields(value: unknown): MediaField[] {
	if (!isVeniceModel(value)) return [];
	const spec = value.model_spec;
	const fields: MediaField[] = [];
	const select = (key: string, label: string, choices: string[], initial?: string) => {
		if (choices?.length)
			fields.push({ key, label, type: 'select', options: choices, default: initial ?? choices[0] });
	};
	if (value.type === 'video') {
		const c = spec.constraints ?? {};
		select('duration', '时长', c.durations);
		const resolutions = c.resolutions ?? [];
		select(
			'resolution',
			'分辨率',
			resolutions,
			[...resolutions].sort((a, b) => resolutionRank(a) - resolutionRank(b))[0]
		);
		select('aspect_ratio', '画面比例', c.aspect_ratios);
		if (c.audio_configurable)
			fields.push({ key: 'audio', label: '生成音轨', type: 'checkbox', default: true });
	}
	if (['tts', 'music'].includes(value.type)) {
		select('voice', '音色', spec.voices, spec.default_voice);
		if (value.type === 'tts')
			select('response_format', '格式', spec.supported_formats, spec.default_format);
		if (value.type === 'tts' || spec.supports_speed) {
			fields.push({
				key: 'speed',
				label: '语速',
				type: 'number',
				min: spec.min_speed ?? 0.25,
				max: spec.max_speed ?? 4,
				step: 0.05,
				default: spec.default_speed ?? 1
			});
		}
	}
	if (value.type === 'music' && !spec.voice_changer) {
		if (spec.duration_options?.length)
			select(
				'duration_seconds',
				'时长（秒）',
				spec.duration_options.map(String),
				String(spec.default_duration)
			);
		else if (spec.default_duration !== undefined)
			fields.push({
				key: 'duration_seconds',
				label: '时长（秒）',
				type: 'number',
				min: spec.min_duration,
				max: spec.max_duration,
				step: 1,
				default: spec.default_duration
			});
		if (spec.supports_lyrics)
			fields.push({
				key: 'lyrics_prompt',
				label: spec.lyrics_required ? '歌词（必填）' : '歌词',
				type: 'textarea'
			});
		for (const [key, label, flag] of [
			['force_instrumental', '纯音乐', 'supports_force_instrumental'],
			['lyrics_optimizer', '自动生成歌词', 'supports_lyrics_optimizer'],
			['loop', '无缝循环', 'supports_loop']
		])
			if (spec[flag]) fields.push({ key, label, type: 'checkbox', default: false });
		if (spec.supports_language_code)
			fields.push({ key: 'language_code', label: '语言代码', type: 'text' });
	}
	if (value.type === 'asr') {
		fields.push({ key: 'language', label: '语言代码（留空自动）', type: 'text' });
		fields.push({ key: 'timestamps', label: '时间戳', type: 'checkbox', default: false });
	}
	if (value.type === 'embedding' && spec.supportsCustomDimensions) {
		fields.push({
			key: 'dimensions',
			label: '向量维数',
			type: 'number',
			min: 1,
			max: spec.embeddingDimensions,
			step: 1
		});
	}
	if (value.type === 'decision')
		fields.push({
			key: 'question',
			label: '判断问题（或在消息中填写结构化 JSON）',
			type: 'textarea'
		});
	return fields;
}

export function mediaOptions(
	model: unknown,
	controls: Record<string, Record<string, string>> = {}
): Record<string, any> {
	if (!isVeniceModel(model)) return {};
	const defaults = Object.fromEntries(
		mediaFields(model)
			.filter((field) => field.default !== undefined)
			.map((field) => [field.key, field.default])
	);
	try {
		const saved = JSON.parse(controls[model.id]?.venice_options ?? '{}');
		return saved && typeof saved === 'object' && !Array.isArray(saved)
			? { ...defaults, ...saved }
			: defaults;
	} catch {
		return defaults;
	}
}

export const mediaRequestParams = (
	model: unknown,
	controls: Record<string, Record<string, string>> = {}
) =>
	isVeniceModel(model) && MEDIA_TYPES.includes(model.type)
		? { venice_options: mediaOptions(model, controls) }
		: {};

export const hasMediaControls = (model: unknown) =>
	isVeniceModel(model) && MEDIA_TYPES.includes(model.type);
