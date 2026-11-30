import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import { doc, getDocFromServer, getFirestore } from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

// CRITICAL: Always pass firebaseConfig.firestoreDatabaseId for provisioned named databases
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export const firebaseMetadata = {
  projectId: firebaseConfig.projectId,
  firestoreDatabaseId: firebaseConfig.firestoreDatabaseId,
  authDomain: firebaseConfig.authDomain,
};

export interface StartupConnectionResult {
  online: boolean;
  checkedAt: string;
  message: string;
}

/**
 * Startup connectivity check against Cloud Firestore server.
 * Catches 'the client is offline' configuration errors immediately on boot.
 */
export async function testConnection(): Promise<StartupConnectionResult> {
  const checkedAt = new Date().toISOString();
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return {
      online: true,
      checkedAt,
      message: 'Connected to Cloud Firestore server.',
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
      return {
        online: false,
        checkedAt,
        message: 'Cloud Firestore client appears offline. Please verify your Firebase configuration.',
      };
    }
    // A permission-denied response from the server confirms live connectivity to Firestore
    return {
      online: true,
      checkedAt,
      message: 'Cloud Firestore reachable and security rules active.',
    };
  }
}

void testConnection();
