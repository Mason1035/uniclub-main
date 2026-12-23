import { describe, expect, it } from 'vitest';
import { isVeniceUpscaler, veniceUpscaleParams } from './veniceUpscale';

const upscaler = {
	id: 'upscaler',
	type: 'upscale',
	owned_by: 'openai',
	openai: { owned_by: 'venice.ai' },
	model_spec: { name: 'Upscaler' }
};

describe('Venice upscaler selection', () => {
	it('only shows resolution controls for a Venice upscaler', () => {
		expect(isVeniceUpscaler(upscaler)).toBe(true);
		expect(isVeniceUpscaler({ ...upscaler, type: 'inpaint' })).toBe(false);
		expect(isVeniceUpscaler({ ...upscaler, openai: { owned_by: 'other' } })).toBe(false);
		expect(isVeniceUpscaler(null)).toBe(false);
	});

	it('sends the chosen scale only for its model and defaults to 2x', () => {
		const choices = { upscaler: { venice_upscale_scale: '4' } };
		expect(veniceUpscaleParams(upscaler, choices)).toEqual({ venice_upscale_scale: 4 });
		expect(veniceUpscaleParams(upscaler, {})).toEqual({ venice_upscale_scale: 2 });
		expect(veniceUpscaleParams({ ...upscaler, type: 'text' }, choices)).toEqual({});
		expect(veniceUpscaleParams({ ...upscaler, id: 'prefix:upscaler' }, choices)).toEqual({
			venice_upscale_scale: 2
		});
	});
});
