<script>
	import { onMount } from 'svelte';
	import { goto } from '$lib/classhub/navigation';
	import { config } from '$lib/stores';

	onMount(() => {
		if (!($config?.features.enable_admin_analytics ?? true)) {
			goto('/admin', { replaceState: true });
		} else {
			goto('/?settings=admin%3Aanalytics', { replaceState: true });
		}
	});
</script>
