<script>
	import {
		addTagById,
		deleteTagById,
		getAllTags,
		getTagsById,
		updateChatById
	} from '$lib/apis/chats';
	import { tags as _tags } from '$lib/stores';
	import { createEventDispatcher, onMount } from 'svelte';

	const dispatch = createEventDispatcher();

	import Tags from '../common/Tags.svelte';
	import { toast } from 'svelte-sonner';

	export let chatId = '';
	export let disabled = false;
	let tags = [];

	const getTags = async () => {
		return await getTagsById(localStorage.llmToken, chatId).catch(async (error) => {
			return [];
		});
	};

	const addTag = async (tagName) => {
		const res = await addTagById(localStorage.llmToken, chatId, tagName).catch(async (error) => {
			toast.error(`${error}`);
			return null;
		});
		if (!res) {
			return;
		}

		tags = await getTags();
		await updateChatById(localStorage.llmToken, chatId, {
			tags: tags
		});

		await _tags.set(await getAllTags(localStorage.llmToken));
		dispatch('add', {
			name: tagName
		});
	};

	const deleteTag = async (tagName) => {
		const res = await deleteTagById(localStorage.llmToken, chatId, tagName);
		tags = await getTags();
		await updateChatById(localStorage.llmToken, chatId, {
			tags: tags
		});

		await _tags.set(await getAllTags(localStorage.llmToken));
		dispatch('delete', {
			name: tagName
		});
	};

	onMount(async () => {
		if (chatId) {
			tags = await getTags();
		}
	});
</script>

<Tags
	{tags}
	{disabled}
	suggestionTags={$_tags ?? []}
	on:delete={(e) => {
		deleteTag(e.detail);
	}}
	on:add={(e) => {
		addTag(e.detail);
	}}
/>
