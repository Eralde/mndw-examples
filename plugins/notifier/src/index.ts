import {mount, unmount} from 'svelte';
import type {PluginContext, PluginInstance} from '@mndw/sdk';
import Notifications from './Notifications.svelte';

export function createInstance(container: HTMLElement, context: PluginContext): PluginInstance {
  const app = mount(Notifications, {
    target: container,
    props: {context: context as Extract<PluginContext, {kind: 'page'}>},
  });

  return {
    async unmount(): Promise<void> {
      await unmount(app);
    },
  };
}
