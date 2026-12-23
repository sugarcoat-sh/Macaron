<script setup lang="ts">
import { computed, onMounted, ref, useTemplateRef } from 'vue';
import { openPage } from '../native.ts';
import type { Question } from '../state/dialogs.ts';
import AppModal from './AppModal.vue';

const props = defineProps<{ question: Question }>();

const prompt = computed(() => props.question.prompt);
/** Answers with a value, such as text, a secret or a choice. Passwords are kept nowhere else. */
const value = ref('');
const filter = ref('');
const input = useTemplateRef<HTMLInputElement>('input');

const choices = computed(() => {
  const text = filter.value.toLowerCase();
  return (prompt.value.choices ?? []).filter(({ label, hint }) =>
    `${label} ${hint ?? ''}`.toLowerCase().includes(text),
  );
});

/** Licence agreements, which have to be readable before they are accepted. */
const page = computed(() => /https:\/\/\S+/.exec(prompt.value.message)?.[0]);

onMounted(() => input.value?.focus());

function submit(): void {
  if (prompt.value.kind === 'confirm') props.question.resolve(true);
  else if (value.value !== '') props.question.resolve(value.value);
}

/** Turning down a question of the backend is an answer. Closing the dialog cancels what it is about. */
function decline(): void {
  props.question.resolve(prompt.value.kind === 'confirm' && !props.question.effects ? false : null);
}
</script>

<template>
  <AppModal :title="prompt.message.replace(page ?? '', '').trim()" @close="question.resolve(null)" @submit="submit">
    <ul v-if="question.effects?.length" class="effects">
      <li v-for="effect of question.effects" :key="effect">{{ effect }}</li>
    </ul>
    <div v-if="page"><button type="button" @click="openPage(page)">Read it first</button></div>
    <p v-if="prompt.problem" class="problem" role="alert">{{ prompt.problem }}</p>
    <input
      v-if="prompt.kind === 'text' || prompt.kind === 'secret'"
      ref="input"
      v-model="value"
      :type="prompt.kind === 'secret' ? 'password' : 'text'"
      :placeholder="prompt.placeholder"
      :aria-label="prompt.message"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
    />
    <template v-if="prompt.kind === 'select'">
      <input v-if="(prompt.choices?.length ?? 0) > 8" ref="input" v-model="filter" type="search" placeholder="Search" />
      <div class="choices" role="listbox" :aria-label="prompt.message">
        <button
          v-for="choice of choices"
          :key="choice.value"
          type="button"
          class="plain"
          role="option"
          :aria-selected="false"
          @click="question.resolve(choice.value)"
        >
          <span class="ellipsis">{{ choice.label }}</span>
          <span class="muted ellipsis">{{ choice.hint }}</span>
        </button>
      </div>
    </template>
    <template #footer>
      <button type="button" @click="decline">{{ prompt.kind === 'confirm' && !question.effects ? 'No' : 'Cancel' }}</button>
      <button
        v-if="prompt.kind !== 'select'"
        type="submit"
        :class="question.destructive ? 'danger' : 'primary'"
        :disabled="prompt.kind !== 'confirm' && value === ''"
      >
        {{ question.action ?? (prompt.kind === 'confirm' ? 'Yes' : 'Continue') }}
      </button>
    </template>
  </AppModal>
</template>

<style scoped>
.effects {
  display: grid;
  gap: 4px;
  padding-left: 18px;
  list-style: disc;
}

.problem {
  color: var(--red);
}

.choices {
  display: grid;
  max-height: 320px;
  margin: 0 -8px;
  overflow-y: auto;
}

.choices button {
  justify-content: space-between;
  gap: 16px;
  min-height: 34px;
}
</style>
