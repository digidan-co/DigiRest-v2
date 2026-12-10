import { defineStore } from 'pinia';
import { ref } from 'vue';

// Reactive mirror of the app navigation. The original `window.switchView`
// (legacy/main.js) remains the source of truth for rendering; this store keeps
// the active view observable so migrated Vue components can bind to it.
export const useUiStore = defineStore('ui', () => {
    const activeView = ref('client');
    const features = ref({
        aiCrm: false,
        aiCrmInbox: false,
        aiCrmBot: false,
        aiCrmTemplates: false,
        aiCrmEmbeddedSignup: false,
    });
    const featuresLoaded = ref(false);
    let pendingFeaturesLoad = null;

    async function loadFeatures(force = false) {
        if (featuresLoaded.value && !force) {
            return features.value;
        }
        if (pendingFeaturesLoad && !force) {
            return pendingFeaturesLoad;
        }
        pendingFeaturesLoad = (async () => {
            try {
                const res = await fetch('/api/features', { cache: 'no-store' });
                if (res.ok) {
                    const data = await res.json();
                    if (data && data.features && typeof data.features === 'object') {
                        features.value = {
                            aiCrm: !!data.features.aiCrm,
                            aiCrmInbox: !!data.features.aiCrmInbox,
                            aiCrmBot: !!data.features.aiCrmBot,
                            aiCrmTemplates: !!data.features.aiCrmTemplates,
                            aiCrmEmbeddedSignup: !!data.features.aiCrmEmbeddedSignup,
                        };
                    }
                }
            } catch (_) {
                // Keep defaults (false) on error so gated modules stay hidden
            } finally {
                featuresLoaded.value = true;
                pendingFeaturesLoad = null;
            }
            return features.value;
        })();
        return pendingFeaturesLoad;
    }

    function hasFeature(key) {
        return !!features.value?.[key];
    }

    function switchView(name) {
        activeView.value = name;
        if (name === 'admin') {
            loadFeatures();
        }
        if (typeof window.switchView === 'function') {
            window.switchView(name);
        }
    }

    return { activeView, features, featuresLoaded, loadFeatures, hasFeature, switchView };
});
