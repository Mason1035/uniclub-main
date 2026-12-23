import { describe, expect, it } from 'vitest';
import { formatVeniceImageError } from './veniceErrors';

describe('Venice image rejection display', () => {
	it('explains the policy rejection in existing saved chat messages', () => {
		const message =
			'Venice 图片请求失败（HTTP 422）。Your prompt violates the content policy of Venice.ai or the model provider';
		const display = formatVeniceImageError(message);
		expect(display).toContain('内容规则拒绝');
		expect(display).toContain('HTTP 422');
		expect(display).not.toContain('Your prompt violates');
	});

	it('keeps parameter validation errors and unrelated provider errors intact', () => {
		for (const message of [
			'Venice 图片请求失败（HTTP 422）。Image is too small',
			'Other provider: Your prompt violates the content policy',
			'图片请求被 Venice 或模型提供商的内容规则拒绝（HTTP 422）。'
		]) {
			expect(formatVeniceImageError(message)).toBe(message);
		}
	});
});
