/**
 * Expo config plugin: declares the two ways to send to the PC without opening
 * ClipLink, a Quick Settings tile and a "Send to PC" text selection action.
 */
const { withAndroidManifest } = require('@expo/config-plugins');

const ACTIVITY = '.QuickSendActivity';
const TILE = '.SendClipboardTileService';

const without = (list, name) => (list ?? []).filter((e) => e.$?.['android:name'] !== name);

module.exports = function withQuickSend(config) {
    return withAndroidManifest(config, (config) => {
        const app = config.modResults.manifest.application[0];

        app.activity = without(app.activity, ACTIVITY);
        app.activity.push({
            $: {
                'android:name': ACTIVITY,
                'android:label': 'Send to PC',
                'android:theme': '@android:style/Theme.Translucent.NoTitleBar',
                'android:exported': 'true',
                'android:excludeFromRecents': 'true',
                'android:taskAffinity': '',
            },
            'intent-filter': [
                {
                    action: [{ $: { 'android:name': 'android.intent.action.PROCESS_TEXT' } }],
                    category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
                    data: [{ $: { 'android:mimeType': 'text/plain' } }],
                },
            ],
        });

        app.service = without(app.service, TILE);
        app.service.push({
            $: {
                'android:name': TILE,
                'android:label': 'Send to PC',
                'android:icon': '@android:drawable/ic_menu_send',
                'android:permission': 'android.permission.BIND_QUICK_SETTINGS_TILE',
                'android:exported': 'true',
            },
            'intent-filter': [
                { action: [{ $: { 'android:name': 'android.service.quicksettings.action.QS_TILE' } }] },
            ],
        });

        return config;
    });
};
