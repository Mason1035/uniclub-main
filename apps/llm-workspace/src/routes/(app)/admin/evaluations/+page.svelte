<script>
	import { goto } from '$lib/classhub/navigation';
	import { onMount } from 'svelte';

	onMount(() => {
		goto('/admin/evaluations/leaderboard', { replaceState: true });
	});
</script>
