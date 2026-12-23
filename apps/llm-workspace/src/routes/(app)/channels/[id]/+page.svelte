<script lang="ts">
	import { page } from '$lib/classhub/stores';

	import Channel from '$lib/components/channel/Channel.svelte';
</script>

<Channel id={$page.params.id} />
