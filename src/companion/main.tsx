/**
 * Entry point for the OMFV Phone Companion mobile web app (`dist-companion/`).
 *
 * Registers every installed component (`src/components/registry.ts`), populates `globalThis.__omfvShared`
 * and `globalThis.__omfvModConsole` so dynamically imported user mods & `/build` drafts execute natively
 * against `hostShim` + `omfv/kit`, starts the WebSocket client, and mounts `<CompanionApp />`.
 */
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { createRoot } from 'react-dom/client';
import * as typebox from 'typebox';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './companion.css';
import * as kit from '../kit';
import { components } from '../components/registry';
import * as omfv from './hostShim';
import { registerComponents } from './hostShim';
import { initCompanionModRuntime, syncCompanionMods } from './modLoader';
import { CompanionApp } from './CompanionApp';
import { startCompanionClient, useCompanionStore } from './wsClient';

// Register all installed components (charts + video/battle/chase) against hostShim.
registerComponents(components, 'installed');

// Expose shared module singletons for dynamically imported user mods (/mods/<name>/main.js).
initCompanionModRuntime(
  {
    omfv,
    'omfv/kit': kit,
    react: React,
    'react/jsx-runtime': jsxRuntime,
    typebox,
  },
  components.map((c) => c.name),
);

// Keep local mod registry synced whenever desktop pushes mod list updates.
useCompanionStore.subscribe((next, prev) => {
  if (next.snapshot.mods !== prev.snapshot.mods || next.token !== prev.token) {
    syncCompanionMods(next.snapshot.mods, next.token);
  }
});

void startCompanionClient();

createRoot(document.getElementById('root')!).render(<CompanionApp />);
