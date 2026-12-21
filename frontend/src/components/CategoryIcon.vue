<script setup>
import { computed } from 'vue';
import { PHOSPHOR_FOOD_ICON_MAP } from '@/utils/phosphorFoodIcons.js';

const props = defineProps({
    name: { type: String, default: '' },
    size: { type: [Number, String], default: 20 },
});

const iconDef = computed(() => {
    const k = String(props.name || '').trim().toLowerCase();
    return k ? (PHOSPHOR_FOOD_ICON_MAP[k] || null) : null;
});
</script>

<template>
    <svg
        v-if="iconDef"
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 256 256"
        :width="size"
        :height="size"
        fill="currentColor"
        aria-hidden="true"
        class="shrink-0"
        v-html="iconDef.inner"
    ></svg>
</template>
