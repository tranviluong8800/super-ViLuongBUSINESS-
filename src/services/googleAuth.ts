import { initializeApp, getApps } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithCredential,
  signInWithPopup,
  signOut,
  User,
} from 'firebase/auth';
import { Capacitor } from '@capacitor/core';
import { FirebaseAuthentication } from '@capacitor-firebase/authentication';
import { GoogleUserProfile } from '../types/app';

const PROFILE_STORAGE_KEY = 'vl_google_profile_v1';
const TOKEN_STORAGE_KEY = 'vl_google_access_token_v1';
const TOKEN_EXPIRY_KEY = 'vl_google_token_expiry_v1';

const SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
].join(' ');

function getFirebaseConfig() {
  return {
    apiKey: import.meta.env.VITE_FIREBASE_API_KEY || '',
    authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || '',
    projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || '',
    appId: import.meta.env.VITE_FIREBASE_APP_ID || '',
  };
}

export function isFirebaseAuthConfigured(): boolean {
  const cfg = getFirebaseConfig();
  return Boolean(cfg.apiKey && cfg.authDomain && cfg.projectId && cfg.appId);
}

function getFirebaseAuthInstance() {
  try {
    const cfg = getFirebaseConfig();
    if (!cfg.apiKey || !cfg.authDomain || !cfg.projectId) {
      return null;
    }
    const app = getApps().length > 0 ? getApps()[0] : initializeApp(cfg);
    return getAuth(app);
  } catch {
    return null;
  }
}

export function saveGoogleProfile(profile: GoogleUserProfile | null) {
  try {
    if (!profile) {
      localStorage.removeItem(PROFILE_STORAGE_KEY);
      return;
    }
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
  } catch {
    // Ignore storage restriction on fresh WebView
  }
}

export function getStoredGoogleProfile(): GoogleUserProfile | null {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as GoogleUserProfile) : null;
  } catch {
    return null;
  }
}

export function getSavedGoogleProfile(): GoogleUserProfile | null {
  return getStoredGoogleProfile();
}

export function getCurrentGoogleUser(): User | null {
  try {
    return getFirebaseAuthInstance()?.currentUser || null;
  } catch {
    return null;
  }
}

export function profileFromFirebaseUser(user: User): GoogleUserProfile {
  return toProfile(user);
}

export function initGoogleAuth(
  onUser: (user: User, token: string | null) => void,
  onTokenCheck?: () => void
): () => void {
  try {
    const auth = getFirebaseAuthInstance();
    if (!auth) {
      onTokenCheck?.();
      return () => {};
    }
    const unsub = onAuthStateChanged(
      auth,
      (user) => {
        try {
          const token = getGoogleAccessToken();
          if (user) {
            saveGoogleProfile(toProfile(user));
            onUser(user, token);
          }
          onTokenCheck?.();
        } catch {
          onTokenCheck?.();
        }
      },
      () => {
        onTokenCheck?.();
      }
    );
    return () => {
      try {
        unsub();
      } catch {
        // Ignore cleanup error
      }
    };
  } catch {
    onTokenCheck?.();
    return () => {};
  }
}

export function getGoogleAccessToken(): string | null {
  try {
    const token = localStorage.getItem(TOKEN_STORAGE_KEY);
    const expiry = Number(localStorage.getItem(TOKEN_EXPIRY_KEY) || '0');
    if (!token) return null;
    if (expiry && Date.now() > expiry) {
      return null;
    }
    return token;
  } catch {
    return null;
  }
}

export function saveGoogleAccessToken(token: string | null, expiresInSeconds = 3500) {
  try {
    if (!token) {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
      localStorage.removeItem(TOKEN_EXPIRY_KEY);
      return;
    }
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
    localStorage.setItem(TOKEN_EXPIRY_KEY, String(Date.now() + expiresInSeconds * 1000));
  } catch {
    // Ignore storage failure
  }
}

function toProfile(user: User): GoogleUserProfile {
  return {
    uid: user.uid,
    displayName: user.displayName || 'Trần Vĩ Lương',
    email: user.email || '',
    photoURL: user.photoURL || undefined,
    signedInAt: new Date().toISOString(),
  };
}

function formatGoogleSignInError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err || '');
  const code = (err as { code?: string })?.code || '';
  const lower = `${code} ${raw}`.toLowerCase();

  if (lower.includes('cancel')) {
    return new Error('Anh đã hủy chọn tài khoản Google. Bấm lại nút Google để đăng nhập.');
  }
  if (lower.includes('10') || lower.includes('developer_error')) {
    return new Error(
      'Lỗi cấu hình SHA-1 / SHA-256 trên Firebase Console (Mã 10). Anh vui lòng kiểm tra lại SHA-1, SHA-256, package com.viluong.ai.business và file google-services.json.'
    );
  }
  if (lower.includes('network')) {
    return new Error('Không có kết nối mạng khi đăng nhập Google. Vui lòng kiểm tra Wi-Fi / 4G.');
  }
  if (lower.includes('requested action is invalid') || lower.includes('unauthorized-domain')) {
    return new Error(
      'Domain hoặc xác thực Google chưa khớp cấu hình Firebase. Hãy kiểm tra Authentication > Sign-in method (Google) trong Firebase Console.'
    );
  }
  return new Error(raw || 'Đăng nhập Google chưa thành công. Anh vui lòng thử lại.');
}

async function signInNativeAndroid(): Promise<{
  user: User | null;
  profile: GoogleUserProfile;
  accessToken: string | null;
}> {
  const nativeResult = await FirebaseAuthentication.signInWithGoogle({
    scopes: SCOPES.split(' '),
  });

  const idToken = nativeResult.credential?.idToken || null;
  const accessToken = nativeResult.credential?.accessToken || null;
  if (accessToken) {
    saveGoogleAccessToken(accessToken, 3500);
  }

  const auth = getFirebaseAuthInstance();
  if (auth && (idToken || accessToken)) {
    const credential = GoogleAuthProvider.credential(idToken, accessToken);
    const userCred = await signInWithCredential(auth, credential);
    const profile = toProfile(userCred.user);
    saveGoogleProfile(profile);
    return { user: userCred.user, profile, accessToken };
  }

  const nativeUser = nativeResult.user;
  if (!nativeUser?.uid && !nativeUser?.email) {
    throw new Error(
      'Không nhận được thông tin tài khoản Google từ máy Android. Vui lòng kiểm tra Google Play Services và google-services.json.'
    );
  }

  const profile: GoogleUserProfile = {
    uid: nativeUser.uid || nativeUser.email || `google-${Date.now()}`,
    displayName: nativeUser.displayName || 'Trần Vĩ Lương',
    email: nativeUser.email || '',
    photoURL: nativeUser.photoUrl || undefined,
    signedInAt: new Date().toISOString(),
  };
  saveGoogleProfile(profile);
  return { user: null, profile, accessToken };
}

export async function googleSignIn(): Promise<{
  user: User | null;
  profile: GoogleUserProfile;
  accessToken: string | null;
}> {
  // On native Android APK, ALWAYS use native Credential Manager / Google Play Services via @capacitor-firebase/authentication
  // Never redirect to firebaseapp.com web popup!
  if (Capacitor.isNativePlatform()) {
    try {
      return await signInNativeAndroid();
    } catch (err: unknown) {
      throw formatGoogleSignInError(err);
    }
  }

  const auth = getFirebaseAuthInstance();
  if (!auth) {
    throw new Error(
      'Chưa cấu hình khóa Firebase Web (VITE_FIREBASE_*). Anh vào Cài đặt hoặc file .env để cấu hình dự án Firebase.'
    );
  }

  try {
    const provider = new GoogleAuthProvider();
    SCOPES.split(' ').forEach((s) => provider.addScope(s));
    provider.setCustomParameters({ prompt: 'select_account' });

    const result = await signInWithPopup(auth, provider);
    const cred = GoogleAuthProvider.credentialFromResult(result);
    const accessToken = cred?.accessToken || null;
    if (accessToken) {
      saveGoogleAccessToken(accessToken, 3500);
    }
    const profile = toProfile(result.user);
    saveGoogleProfile(profile);
    return { user: result.user, profile, accessToken };
  } catch (err: unknown) {
    throw formatGoogleSignInError(err);
  }
}

export async function googleSignOut(): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    try {
      await FirebaseAuthentication.signOut();
    } catch {
      // Ignore native sign out error
    }
  }
  const auth = getFirebaseAuthInstance();
  if (auth) {
    try {
      await signOut(auth);
    } catch {
      // Ignore Firebase Auth sign out error
    }
  }
  saveGoogleAccessToken(null);
  saveGoogleProfile(null);
}
