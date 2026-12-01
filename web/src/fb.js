import { initializeApp } from 'firebase/app';
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from 'firebase/app-check';
import { getAuth, browserSessionPersistence, setPersistence } from 'firebase/auth';
import { getFirestore } from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
import { getFunctions, httpsCallable, connectFunctionsEmulator } from 'firebase/functions';

const e = import.meta.env;
export const app = initializeApp({ apiKey: e.VITE_FIREBASE_API_KEY, authDomain: e.VITE_FIREBASE_AUTH_DOMAIN, projectId: e.VITE_FIREBASE_PROJECT_ID,
  storageBucket: e.VITE_FIREBASE_STORAGE_BUCKET, appId: e.VITE_FIREBASE_APP_ID });
if (e.DEV) self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;                 // dev only: register the printed token in the console
if (e.VITE_RECAPTCHA_ENTERPRISE_KEY) initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(e.VITE_RECAPTCHA_ENTERPRISE_KEY), isTokenAutoRefreshEnabled: true });
export const auth = getAuth(app); setPersistence(auth, browserSessionPersistence);   // closing the tab ends the session
export const db = getFirestore(app);
export const storage = getStorage(app);
const fns = getFunctions(app, e.VITE_FUNCTIONS_REGION || 'asia-south1');
if (e.DEV && e.VITE_USE_EMULATORS) connectFunctionsEmulator(fns, 'localhost', 5001);
export const call = async (name, data) => (await httpsCallable(fns, name)(data)).data;
