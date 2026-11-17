<script setup lang="ts">
import SvgIcon from '@sf/components/SvgIcon.vue';
import { useHostedTab } from '@sf/composables/useHostedTab';
import { kIsMobile } from '@sf/composables/useWorkspace';
import { createViewListenerBinder } from '@sf/lib/overlayHost';
import { computed, inject, onBeforeUnmount, onMounted, type Ref, ref, watch } from 'vue';
import type { MessageImage } from './MessageImages.vue';

const props = defineProps<{ images: MessageImage[]; start: number; text?: string }>();
const emit = defineEmits<{ close: [] }>();

const injectedMobile = inject<Ref<boolean> | null>(kIsMobile, null);
const isMobile = computed(() => injectedMobile?.value ?? false);

const idx = ref(Math.min(Math.max(0, props.start), props.images.length - 1));
const urls = computed(() => props.images.map((im) => `data:${im.mimeType};base64,${im.data}`));

function prev() {
  idx.value = (idx.value - 1 + props.images.length) % props.images.length;
}

function next() {
  idx.value = (idx.value + 1) % props.images.length;
}

const SWIPE_THRESHOLD = 50;
const dragging = ref(false);
const dragX = ref(0);
let dragStartX = 0;
let dragActive = false;

function onDragStart(e: PointerEvent) {
  if (!isMobile.value || props.images.length < 2) return;
  dragActive = true;
  dragStartX = e.clientX;
  dragging.value = true;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
}

function onDragMove(e: PointerEvent) {
  if (!dragActive) return;
  dragX.value = e.clientX - dragStartX;
}

function onDragEnd() {
  if (!dragActive) return;
  dragActive = false;
  dragging.value = false;
  const dx = dragX.value;
  dragX.value = 0;
  if (dx > SWIPE_THRESHOLD) prev();
  else if (dx < -SWIPE_THRESHOLD) next();
}

function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    emit('close');
  } else if (e.key === 'ArrowLeft') {
    prev();
  } else if (e.key === 'ArrowRight') {
    next();
  }
}

const rootEl = ref<HTMLElement | null>(null);
const hostedTab = useHostedTab();
const keyBinding = createViewListenerBinder(
  (view) => view.addEventListener('keydown', onKey),
  (view) => view.removeEventListener('keydown', onKey),
);
onMounted(() => keyBinding.sync(rootEl.value));
watch(
  () => hostedTab?.view.value ?? window,
  () => keyBinding.sync(rootEl.value),
  { flush: 'post' },
);
onBeforeUnmount(() => keyBinding.release());
</script>

<template>
  <div
    ref="rootEl"
    class="img-review"
    :class="{ 'img-review--multi': images.length > 1 && !isMobile }"
    @click.self="emit('close')"
  >
    <button class="img-review-close" title="Close (Esc)" @click="emit('close')"><SvgIcon name="✕" /></button>
    <button
      v-if="images.length > 1 && !isMobile"
      class="img-review-nav img-review-nav--prev"
      title="Previous image (←)"
      @click="prev"
    ><SvgIcon name="‹" /></button>
    <button
      v-if="images.length > 1 && !isMobile"
      class="img-review-nav img-review-nav--next"
      title="Next image (→)"
      @click="next"
    ><SvgIcon name="›" /></button>
    <div v-if="text" class="img-review-text">{{ text }}</div>
    <div class="img-review-stage">
      <img
        :src="urls[idx]"
        class="img-review-main"
        :class="{ 'img-review-main--drag': dragging }"
        :style="dragging ? { transform: `translateX(${dragX}px)` } : undefined"
        draggable="false"
        alt="reviewed image"
        @pointerdown="onDragStart"
        @pointermove="onDragMove"
        @pointerup="onDragEnd"
        @pointercancel="onDragEnd"
      />
    </div>
    <div v-if="images.length > 1" class="img-review-gallery">
      <button
        v-for="(im, i) in images"
        :key="i"
        class="img-review-thumb"
        :class="{ 'img-review-thumb--active': i === idx }"
        :title="`Image ${i + 1} of ${images.length}`"
        @click="idx = i"
      >
        <img :src="urls[i]" alt="thumbnail" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.img-review {
  position: absolute;
  inset: 0;
  z-index: 40;
  display: flex;
  flex-direction: column;
  background: rgba(8, 9, 12, 0.86);
  user-select: none;
}
.img-review-stage {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 34px 18px 6px;
}
.img-review--multi .img-review-stage {
  padding: 34px 60px 6px;
}
.img-review-main {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: 6px;
  box-shadow: 0 4px 24px rgba(0, 0, 0, 0.55);
  touch-action: pan-y;
  transition: transform 160ms ease-out;
}
.img-review-main--drag {
  transition: none;
}
.img-review-close {
  position: absolute;
  top: 8px;
  right: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
  font-size: 15px;
  cursor: pointer;
}
.img-review-close:hover {
  background: rgba(255, 255, 255, 0.22);
}
.img-review-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border: none;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
  font-size: 20px;
  cursor: pointer;
  z-index: 1;
}
.img-review-nav:hover {
  background: rgba(255, 255, 255, 0.22);
}
.img-review-nav--prev {
  left: 12px;
}
.img-review-nav--next {
  right: 12px;
}
.img-review-text {
  margin: 40px 24px 0;
  padding: 10px 14px;
  max-height: 30vh;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.08);
  color: var(--sf-text, #e8e8ea);
  font-family: var(--sf-font, inherit);
  font-size: 16px;
  line-height: 1.5;
}
.img-review-gallery {
  display: flex;
  justify-content: center;
  gap: 8px;
  padding: 8px 14px 14px;
  overflow-x: auto;
}
.img-review-thumb {
  flex: 0 0 auto;
  width: 60px;
  height: 60px;
  padding: 0;
  border: 2px solid transparent;
  border-radius: 6px;
  overflow: hidden;
  background: none;
  cursor: pointer;
}
.img-review-thumb img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.img-review-thumb--active {
  border-color: var(--sf-accent);
}
</style>
