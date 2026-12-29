/** A plugin with code, to try in the sample and to start your own from. */

export const starter = (title: string) => `// What Appliance runs when this plugin is on. \`shell.ui\` is Aluminium,
// which draws everything here. src/extend.ts in Appliance says what \`shell\` can do.
export default function start(shell) {
  const { Button, Column, Row, Text } = shell.ui;

  // A page of its own, in the sidebar.
  shell.page({
    id: 'overview',
    title: ${JSON.stringify(title)},
    icon: 'list',
    view: () =>
      Column(
        Text(${JSON.stringify(title)}).fontWeight(600),
        ...shell.appliances().map((appliance) =>
          Row(
            Text(appliance.title).grow(),
            Text(appliance.running ? 'Running' : 'Not ready'),
            Button('Open').onClick(() => shell.open(appliance.name))
          ).gap(12).align('center')
        )
      ).gap(16).padding(20).align('stretch'),
  });

  // A line along the bottom of the Workspace.
  shell.strip(() => {
    const running = shell.appliances().filter((appliance) => appliance.running).length;
    return Text(running + ' of ' + shell.appliances().length + ' running');
  });

  // An entry in the menus of the Workspace.
  shell.command({ id: 'open', title: ${JSON.stringify(`Show ${title}`)}, key: 'o', run: () => shell.open('overview') });
}
`;
