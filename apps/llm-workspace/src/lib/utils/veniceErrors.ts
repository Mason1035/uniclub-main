/** Explain Venice policy errors already stored in chat history. */
export const formatVeniceImageError = (message: string): string => {
	const status = message.match(/^Venice\s+图片请求失败\s*[（(]HTTP\s+(\d{3})[）)]/);
	const detail = message.toLowerCase();
	if (
		!status ||
		!detail.includes('content policy') ||
		!['violat', 'reject', 'block', 'not allowed'].some((word) => detail.includes(word))
	) {
		return message;
	}

	return (
		`图片请求被 Venice 或模型提供商的内容规则拒绝（HTTP ${status[1]}）。` +
		'请使用符合服务规则的图片与描述；如认为误判，请联系 Venice 支持。'
	);
};
