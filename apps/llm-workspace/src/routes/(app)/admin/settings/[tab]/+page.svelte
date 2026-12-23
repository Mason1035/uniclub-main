<script>
	import { goto } from '$lib/classhub/navigation';
	import { page } from '$lib/classhub/stores';
	import { onMount } from 'svelte';

	onMount(() => {
		const params = new URLSearchParams($page.url.searchParams);
		params.set('settings', `admin:${$page.params.tab ?? 'general'}`);
		goto(`/?${params.toString()}`, { replaceState: true });
	});
</script>
