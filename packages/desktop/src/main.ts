import { createApp } from 'vue';
import App from './App.vue';
import { notifyError } from './state/notices.ts';
import './styles.css';

const app = createApp(App);
app.config.errorHandler = (error) => {
  console.error(error);
  notifyError(error);
};
app.mount('#app');
