import { isOpenAIImageModel, isVeniceModel, VENICE_MODEL_TYPES } from './veniceModels';
export { VENICE_MODEL_TYPES } from './veniceModels';

type Quote = { usd?: number };
type Pricing = {
	input?: Quote;
	output?: Quote;
	cache_input?: Quote;
	cache_write?: Quote;
	generation?: Quote;
	inpaint?: Quote;
	upscale?: Record<string, Quote>;
	resolutions?: Record<string, Quote>;
	quality?: Record<string, Record<string, Quote>>;
	per_audio_second?: Quote;
	per_second?: Quote;
	per_thousand_characters?: Quote;
	durations?: Record<string, Quote>;
	quoted?: Quote & { specification?: string };
	inputImages?: { included?: number; additional?: Quote };
	extended?: {
		context_token_threshold?: number;
		input?: Quote;
		output?: Quote;
		cache_input?: Quote;
	};
};
type VeniceModel = {
	type?: string;
	model_spec?: {
		uncensored?: boolean;
		pricing?: Pricing;
		constraints?: { defaultResolution?: string };
		default_duration?: number;
	};
};

const usd = (quote?: Quote) =>
	typeof quote?.usd === 'number' && Number.isFinite(quote.usd) && quote.usd >= 0
		? '$' + quote.usd.toLocaleString('en-US', { maximumFractionDigits: 8 })
		: '未提供';

export function venicePricing(value: unknown) {
	if (!value || typeof value !== 'object') return null;
	const model = value as VeniceModel;
	const spec = model?.model_spec;
	if (!isVeniceModel(value) && !isOpenAIImageModel(value)) return null;
	if (!spec || !model.type) return null;
	const pricing = spec.pricing ?? {};
	const category = VENICE_MODEL_TYPES[model.type] ?? model.type;
	const notes: string[] = [];
	const single = (input: string, output: string, unit: string) => ({
		category,
		input,
		output,
		cache: '不适用',
		unit,
		notes
	});
	if (isOpenAIImageModel(value)) {
		return single('不适用', '以 OpenAI 账户实际计费为准', 'USD / 张');
	}
	if (model.type === 'video') {
		if (pricing.quoted?.specification) notes.push(pricing.quoted.specification);
		else notes.push('价格随时长、分辨率及音轨变化；选择规格后可查询报价');
		return single('不适用', pricing.quoted ? usd(pricing.quoted) : '按规格询价', 'USD / 次');
	}
	if (model.type === 'tts') return single(usd(pricing.input), '不适用', 'USD / 百万字符');
	if (model.type === 'asr') return single(usd(pricing.per_audio_second), '不适用', 'USD / 音频秒');
	if (model.type === 'music') {
		if (pricing.per_thousand_characters) {
			return single(usd(pricing.per_thousand_characters), '不适用', 'USD / 千字符');
		}
		if (pricing.per_second) return single('不适用', usd(pricing.per_second), 'USD / 秒');
		const durations = Object.entries(pricing.durations ?? {});
		if (durations.length) {
			notes.push(durations.map(([seconds, quote]) => seconds + ' 秒 ' + usd(quote)).join(' · '));
			const tier = String(spec.default_duration ?? durations[0][0]);
			return single('不适用', usd(pricing.durations?.[tier]), 'USD / 次 · ' + tier + ' 秒档');
		}
		return single('不适用', usd(pricing.generation), 'USD / 次');
	}
	if (model.type === 'upscale') {
		const quotes = pricing.upscale ?? {};
		notes.push('2 倍 ' + usd(quotes['2x']) + ' · 4 倍 ' + usd(quotes['4x']));
		return {
			category,
			input: '不适用',
			output: usd(quotes['2x']),
			cache: '不适用',
			unit: 'USD / 张 · 默认 2 倍',
			notes
		};
	}
	if (['text', 'embedding', 'decision'].includes(model.type)) {
		if (pricing.cache_write) notes.push('缓存写入 ' + usd(pricing.cache_write) + ' / 百万 token');
		const extended = pricing.extended;
		if (extended?.context_token_threshold) {
			notes.push(
				'上下文超过 ' +
					extended.context_token_threshold.toLocaleString('en-US') +
					' token：输入 ' +
					usd(extended.input) +
					' / 输出 ' +
					usd(extended.output) +
					' / 缓存命中 ' +
					usd(extended.cache_input)
			);
		}
		return {
			category,
			input: usd(pricing.input),
			output: usd(pricing.output),
			cache: usd(pricing.cache_input),
			unit: 'USD / 百万 token',
			notes
		};
	}

	const resolution = spec.constraints?.defaultResolution;
	const resolutions = pricing.resolutions ?? {};
	const resolutionPrices = Object.entries(resolutions).map(
		([tier, price]) => tier + ' ' + usd(price)
	);
	if (resolutionPrices.length) notes.push(resolutionPrices.join(' · '));
	for (const [tier, qualities] of Object.entries(pricing.quality ?? {})) {
		notes.push(
			tier +
				'：' +
				Object.entries(qualities)
					.map(([quality, quote]) => quality + ' ' + usd(quote))
					.join(' / ')
		);
	}
	const inputImages = pricing.inputImages;
	if (inputImages?.additional) {
		notes.push(
			'含 ' +
				(inputImages.included ?? 0) +
				' 张输入图；额外输入图 ' +
				usd(inputImages.additional) +
				' / 张'
		);
	}
	const output =
		(resolution ? resolutions[resolution] : undefined) ??
		pricing.inpaint ??
		pricing.generation ??
		Object.values(resolutions)[0];
	return {
		category,
		input: inputImages?.additional ? usd(inputImages.additional) : '不适用',
		output: usd(output),
		cache: '不适用',
		unit: 'USD / 张' + (resolution ? ' · 默认 ' + resolution : ''),
		notes
	};
}
