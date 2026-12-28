// @vitest-environment jsdom
// The stylesheets reach into @able.online/design by class name and data attribute. This
// draws the components and says which selector finds nothing after a new version of able.
import {
  Badge,
  Button,
  DesignProvider,
  Dialog,
  ListBoxItem,
  Menu,
  MenuItem,
  MenuTrigger,
  Popover,
  PopoverTrigger,
  Select,
  Sidebar,
  SidebarItem,
  Switch,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  TextField,
  Toast,
  ToastQueue,
  Tooltip,
  TooltipTrigger,
} from '@able.online/design/react';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { kit } from '../src/index.js';
import { needs, sheets } from './css.ts';

// able puts data-able-kit on the popover itself, but around the dialog and the toast.
// The stylesheet allows for both on each, so one of the two finds nothing.
const spare = [
  '[data-able-kit] :is(.able-Popover)',
  ':is(.able-Modal)[data-able-kit]',
  ':is(.able-Toast)[data-able-kit]',
];
const wanted = [...new Set(sheets.flatMap(({ rules }) => rules.flatMap((rule) => needs(rule.selector))))].filter(
  (selector) => !spare.includes(selector)
);
const found = new Set<string>();
const look = () => wanted.forEach((selector) => document.querySelector(selector) && found.add(selector));

const show = (children: ReactNode) => {
  render(
    <DesignProvider kit={kit} scheme="dark">
      {children}
    </DesignProvider>
  );
  look();
};

/** Appliance's own parts. The kit has only their styles, so this is their markup. */
const Own = () => (
  <>
    <Badge tone="info" className="appliance-activity">
      <svg className="appliance-spinner" />
      Starting
    </Badge>
    <Badge className="appliance-sandbox">Sandbox</Badge>
    <span className="appliance-pending">
      <i className="appliance-dot" data-activity="pulse" />
    </span>
    <section className="appliance-log" data-open="" data-height="compact">
      <div className="appliance-log-bar">
        <i className="appliance-log-chevron" data-open="" />
      </div>
      <div className="appliance-log-lines">
        <p className="appliance-log-empty" />
        {['info', 'ok', 'warn', 'error'].map((level) => (
          <div key={level} className="appliance-log-line">
            <span className="appliance-log-time" />
            <span className="appliance-log-level" data-level={level} />
            <span />
          </div>
        ))}
      </div>
    </section>
    <span className="weight-label" data-active="true">
      <span className="weight-label-ghost" />
      <span className="weight-label-text" />
    </span>
  </>
);

beforeAll(async () => {
  // jsdom has no animations. One that never ends keeps what is entering or leaving in view.
  class Endless {
    animationName = 'able-toast-out';
    playState = 'running';
    finished = new Promise(() => {});
  }
  Element.prototype.getAnimations = () => [new Endless() as unknown as Animation];
  vi.stubGlobal('CSS', { escape: (text: string) => text });
  vi.stubGlobal('CSSTransition', class {});
  vi.stubGlobal('CSSAnimation', Endless);
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const user = userEvent.setup();

  show(<Own />);
  cleanup();

  show(
    <>
      <TextField label="Name" />
      <TextField label="Port" isInvalid errorMessage="Not a port" />
      <Switch defaultSelected>Public</Switch>
      <Switch defaultSelected isDisabled>
        Backups
      </Switch>
      <Tabs>
        <TabList aria-label="Views">
          <Tab id="logs">
            <span className="appliance-tab-label" data-label="Logs">
              Logs
            </span>
          </Tab>
        </TabList>
        <TabPanel id="logs">Lines</TabPanel>
      </Tabs>
    </>
  );
  for (const name of ['Name', 'Port']) {
    await user.click(screen.getByLabelText(name));
    look();
    await user.tab();
    await user.tab({ shift: true });
    look();
  }
  cleanup();

  show(
    <Sidebar aria-label="Pages">
      <div className="hover-glide">
        <i className="hover-glide-highlight" data-hover-glide-highlight="" />
        <SidebarItem href="#a" isCurrent>
          Apps
        </SidebarItem>
        <SidebarItem href="#b">Keys</SidebarItem>
      </div>
    </Sidebar>
  );
  const row = screen.getByText('Keys');
  await user.hover(row);
  look();
  await user.pointer({ keys: '[MouseLeft>]', target: row });
  look();
  cleanup();

  const dialog = (isOpen: boolean) => (
    <DesignProvider kit={kit} scheme="dark">
      <Dialog title="Delete" isOpen={isOpen}>
        Sure?
      </Dialog>
    </DesignProvider>
  );
  const { rerender } = render(dialog(true));
  look();
  rerender(dialog(false));
  look();
  cleanup();

  show(
    <>
      <PopoverTrigger>
        <Button>More</Button>
        <Popover>Text</Popover>
      </PopoverTrigger>
      <MenuTrigger>
        <Button>Actions</Button>
        <Menu>
          <MenuItem>Stop</MenuItem>
        </Menu>
      </MenuTrigger>
      <Select label="Region">
        <ListBoxItem id="a">Near</ListBoxItem>
      </Select>
    </>
  );
  for (const name of [/More/, /Actions/, /Region/]) {
    await user.click(screen.getByRole('button', { name }));
    look();
    await user.keyboard('{Escape}');
    look();
  }
  cleanup();

  show(
    <TooltipTrigger delay={0}>
      <Button>Copy</Button>
      <Tooltip>Copies the address</Tooltip>
    </TooltipTrigger>
  );
  await user.tab();
  look();
  await user.keyboard('{Escape}');
  look();
  cleanup();

  const queue = new ToastQueue();
  show(<Toast queue={queue} />);
  let key = '';
  act(() => void (key = queue.add({ title: 'Saved' })));
  look();
  act(() => queue.close(key));
  look();
});
afterAll(cleanup);

it.each(wanted)('%s', (selector) => expect(found).toContain(selector));
