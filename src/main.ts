import { createApp } from 'vue';
import App from './App.vue';
import './dashboard.css';
import { t } from './i18n/index.ts';

document.title = t.brand;
createApp(App).mount('#app');
