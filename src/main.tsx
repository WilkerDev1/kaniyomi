import './index.css';
import { journal } from './lib/journal';

// First of all, what the webview lost when the app was last closed: the rest reads its storage as it loads.
void (journal?.restore() ?? Promise.resolve(0)).then(() => import('./start'));
