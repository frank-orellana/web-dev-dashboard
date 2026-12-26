import { createApp } from 'vue';
import App from './App.vue';
import './dashboard.css';
import { DEFAULT_TITLE } from './title.ts';

document.title = DEFAULT_TITLE;
createApp(App).mount('#app');
