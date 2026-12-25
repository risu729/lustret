// The addresses of the owner's pages. All but the chart comes in one file, so going
// to another page loads no code.
import {
  type RouterHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { ListPage } from "./list.tsx";
import type { Live } from "./live.ts";
import { StagePage } from "./stage.tsx";

export function app(live: Live, history?: RouterHistory) {
  const root = createRootRoute();
  const list = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <ListPage live={live} />,
  });
  const task = createRoute({
    getParentRoute: () => root,
    path: "/task/$task",
    component: function TaskPage() {
      const { task: name } = task.useParams();
      return <StagePage key={name} live={live} place="task" name={name} />;
    },
  });
  const profile = createRoute({
    getParentRoute: () => root,
    path: "/profile/$name",
    component: function ProfilePage() {
      const { name } = profile.useParams();
      return <StagePage key={name} live={live} place="profile" name={name} />;
    },
  });
  const routeTree = root.addChildren([list, task, profile]);
  return createRouter({ routeTree, ...(history && { history }) });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof app>;
  }
}
