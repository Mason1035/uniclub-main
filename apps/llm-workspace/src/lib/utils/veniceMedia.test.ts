import { describe, expect, it } from 'vitest';
import { mediaFields, mediaOptions, mediaRequestParams } from './veniceMedia';

const model = (type: string, spec = {}) => ({
	id: type,
	type,
	provider: 'venice',
	model_spec: spec
});

describe('Venice model-specific controls', () => {
	it('only sends parameters for the selected model', () => {
		const controls = { music: { venice_options: JSON.stringify({ duration_seconds: 60 }) } };
		expect(mediaRequestParams(model('text'), controls)).toEqual({});
		expect(mediaRequestParams(model('music'), controls).venice_options).toEqual({
			duration_seconds: 60
		});
		expect(mediaOptions(model('asr'), controls)).not.toHaveProperty('duration_seconds');
	});
	it('offers supported video choices and starts at the lowest listed resolution', () => {
		const video = model('video', {
			constraints: {
				durations: ['5s', '10s'],
				resolutions: ['4k', '1080p', '480p'],
				aspect_ratios: ['16:9'],
				audio_configurable: true
			}
		});
		expect(mediaOptions(video, {}).resolution).toBe('480p');
		expect(mediaFields(video).find((field) => field.key === 'duration')?.options).toEqual([
			'5s',
			'10s'
		]);
	});
	it('shows lyrics and voice fields only when the model supports them', () => {
		expect(mediaFields(model('music')).some((field) => field.key === 'lyrics_prompt')).toBe(false);
		expect(
			mediaFields(model('music', { supports_lyrics: true })).some(
				(field) => field.key === 'lyrics_prompt'
			)
		).toBe(true);
		expect(
			mediaFields(model('tts', { voices: ['A', 'B'] })).find((field) => field.key === 'voice')
				?.options
		).toEqual(['A', 'B']);
	});
});
