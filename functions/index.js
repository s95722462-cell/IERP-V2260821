// index.js — iERP 커넥터(클로드용)를 Firebase Functions 에 올리는 곳. 본체는 app.js.
// 클로드 앱에 이 함수의 주소 + /mcp 를 「맞춤 커넥터」로 추가하면, 클로드에 말해서 iERP 의
// AI 임시 전표를 만들 수 있다. Claude API 를 부르지 않으므로 API 요금이 없다.
'use strict';

const { onRequest } = require('firebase-functions/v2/https');
const admin = require('firebase-admin');
const { createApp } = require('./app');
const { firestoreStore } = require('./store');

admin.initializeApp();

// 화면(js/main.js)과 같은 값 — 공개해도 되는 식별자다
const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyAQgNQ4kCEFtGiP1JZVs_S5hrrvmGxWbkc',
  authDomain: 'ierpv2.firebaseapp.com',
  projectId: 'ierpv2'
};

const app = createApp({
  store: firestoreStore(admin.firestore(), admin.firestore.FieldValue),
  verifyIdToken: (t) => admin.auth().verifyIdToken(t, true),
  firebaseConfig: FIREBASE_CONFIG
});

exports.ierpMcp = onRequest({ region: 'asia-northeast3', memory: '256MiB', timeoutSeconds: 60, maxInstances: 5, invoker: 'public' }, app);
