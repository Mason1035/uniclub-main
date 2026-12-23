<script lang="ts">
	import { goto } from '$lib/classhub/navigation';
	import { onMount } from 'svelte';

	onMount(() => {
		goto('/admin/users', { replaceState: true });
	});
</script>
