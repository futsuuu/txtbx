import { createRouter, useLocation, useMatch } from "@solidjs/router";
import type { JSX } from "@solidjs/web";
import { ComposerScope } from "./composer.tsx";
import { MainChat } from "./main-chat.tsx";
import { Project } from "./project.tsx";
import { Projects } from "./projects.tsx";
import { Settings } from "./settings.tsx";

const Router = createRouter({
  routes: [
    { path: "/", component: MainChat },
    { path: "/projects", component: Projects },
    { path: "/projects/:projectId", component: Project },
    { path: "/settings", component: Settings },
    { path: "/*rest", component: NotFound },
  ],
});

export function App() {
  return (
    <ComposerScope>
      <Router>{(props) => <Shell>{props.children}</Shell>}</Router>
    </ComposerScope>
  );
}

function Shell(props: { children: JSX.Element }) {
  const location = useLocation();
  const pathname = () => location.pathname.replace(/\/+$/, "") || "/";
  const project = useMatch(() => "/projects/:projectId");
  return (
    <main>
      <h1>txtbx</h1>
      <nav class="actions" aria-label="Primary">
        <a href="/" aria-current={pathname() === "/" ? "page" : undefined}>
          Main
        </a>
        <a
          href="/projects"
          aria-current={pathname() === "/projects" ? "page" : project() ? "location" : undefined}
        >
          Projects
        </a>
        <a href="/settings" aria-current={pathname() === "/settings" ? "page" : undefined}>
          Settings
        </a>
      </nav>
      {props.children}
    </main>
  );
}

function NotFound() {
  return <h2>404 — Page not found</h2>;
}
