import { describe, expect, it } from 'vitest';
import { venicePricing } from './venicePricing';

const model = (type: string, pricing: object, constraints = {}) => ({
	type,
	provider: 'venice',
	model_spec: { uncensored: true, pricing, constraints }
});

describe('Venice list prices', () => {
	it('shows standard models as well as uncensored models', () => {
		expect(
			venicePricing({
				...model('text', { input: { usd: 2 } }),
				model_spec: { uncensored: false, pricing: { input: { usd: 2 } } }
			})?.input
		).toBe('$2');
	});
	it('uses characters for TTS, seconds for ASR and music duration tiers', () => {
		expect(venicePricing(model('tts', { input: { usd: 3.5 } }))?.unit).toBe('USD / 百万字符');
		expect(venicePricing(model('asr', { per_audio_second: { usd: 0.0001 } }))?.input).toBe(
			'$0.0001'
		);
		expect(venicePricing(model('asr', { per_audio_second: { usd: 0.0001 } }))?.unit).toBe(
			'USD / 音频秒'
		);
		expect(venicePricing(model('music', { per_second: { usd: 0.002875 } }))?.output).toBe(
			'$0.002875'
		);
		const music = {
			...model('music', { durations: { '60': { usd: 0.03 }, '90': { usd: 0.04 } } })
		};
		expect(venicePricing(music)?.notes.join(' ')).toContain('60 秒 $0.03');
	});
	it('marks variable video pricing and retains embedding and decision token prices', () => {
		expect(venicePricing(model('video', {}))?.output).toBe('按规格询价');
		for (const kind of ['embedding', 'decision']) {
			expect(
				venicePricing(model(kind, { input: { usd: 0.042 }, output: { usd: 0 } }))?.output
			).toBe('$0');
		}
	});
	it('shows both upscaler quotes without requiring an uncensored label', () => {
		const result = venicePricing({
			id: 'upscaler',
			type: 'upscale',
			owned_by: 'venice.ai',
			model_spec: {
				pricing: {
					generation: { usd: 0.01 },
					upscale: { '2x': { usd: 0.02 }, '4x': { usd: 0.08 } }
				}
			}
		});
		expect(result?.category).toBe('图片放大');
		expect(result?.input).toBe('不适用');
		expect(result?.output).toBe('$0.02');
		expect(result?.cache).toBe('不适用');
		expect(result?.notes).toContain('2 倍 $0.02 · 4 倍 $0.08');
	});

	it('keeps small cache-hit prices and zero prices without rounding them to zero', () => {
		const result = venicePricing(
			model('text', {
				input: { usd: 0 },
				output: { usd: 1.32 },
				cache_input: { usd: 0.00825 }
			})
		);
		expect(result?.input).toBe('$0');
		expect(result?.output).toBe('$1.32');
		expect(result?.cache).toBe('$0.00825');
		expect(result?.unit).toBe('USD / 百万 token');
	});

	it('distinguishes missing cache prices from free cache hits', () => {
		expect(venicePricing(model('text', { input: { usd: 0.2 } }))?.cache).toBe('未提供');
	});

	it('shows image resolution quotes by image rather than by token', () => {
		const result = venicePricing(
			model(
				'image',
				{
					resolutions: { '1K': { usd: 0.05 }, '2K': { usd: 0.09 } }
				},
				{ defaultResolution: '1K' }
			)
		);
		expect(result?.output).toBe('$0.05');
		expect(result?.unit).toContain('USD / 张');
		expect(result?.input).toBe('不适用');
		expect(result?.cache).toBe('不适用');
		expect(result?.notes).toContain('1K $0.05 · 2K $0.09');
	});

	it('shows additional input-image charges and normalizes floating point tails', () => {
		const result = venicePricing(
			model('inpaint', {
				inpaint: { usd: 0.06 },
				inputImages: { included: 1, additional: { usd: 0.0034500000000000004 } }
			})
		);
		expect(result?.input).toBe('$0.00345');
		expect(result?.notes).toContain('含 1 张输入图；额外输入图 $0.00345 / 张');
	});

	it('does not hide the higher long-context rate', () => {
		const result = venicePricing(
			model('text', {
				input: { usd: 0.625 },
				output: { usd: 3.75 },
				extended: { context_token_threshold: 256000, input: { usd: 2.5 }, output: { usd: 7.5 } }
			})
		);
		expect(result?.notes).toContain(
			'上下文超过 256,000 token：输入 $2.5 / 输出 $7.5 / 缓存命中 未提供'
		);
	});

	it('does not fabricate a price for malformed or unrelated provider data', () => {
		expect(venicePricing({})).toBeNull();
		expect(venicePricing(model('text', { input: { usd: -1 } }))?.input).toBe('未提供');
	});
});
