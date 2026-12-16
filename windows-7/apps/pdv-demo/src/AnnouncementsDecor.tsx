import { useEffect } from "react";
import { createNotices } from "./noticeUi";
import "./notice-ui.css";

// O Nexus abre direto no caixa. O popup só aparece nas telas de gestão; no caixa fica apenas o ícone.
const POPUP_ROUTES = new Set(["/vendas", "/financeiro", "/gestao", "/administracao", "/configuracoes"]);
const currentRoute = () => window.location.hash.replace(/^#/, "") || "/caixa";

export function AnnouncementsDecor() {
  useEffect(() => {
    const bridge = (window as any).nexusDesktop?.announcements;
    if (!bridge) return;
    const host = document.createElement("div");
    host.className = "notice-host";
    Object.assign(host.style, { position: "fixed", zIndex: "90", bottom: "52px", color: "#fff", visibility: "hidden" });
    document.body.append(host);

    // Acompanha o menu lateral, que pode estar à esquerda ou à direita e ser recolhido.
    let sidebar: Element | null = null;
    let finder = 0;
    const place = () => {
      const box = sidebar?.getBoundingClientRect();
      if (!box) return;
      host.style.left = `${Math.round(box.left + Math.min(14, Math.max(0, (box.width - 44) / 2)))}px`;
      host.style.visibility = "visible";
    };
    const observer = new ResizeObserver(place);
    const find = () => {
      sidebar = document.querySelector("#root aside");
      if (!sidebar) return;
      window.clearInterval(finder);
      observer.observe(sidebar);
      observer.observe(document.body);
      place();
    };
    finder = window.setInterval(find, 400);
    window.addEventListener("resize", place);

    const notices = createNotices({
      host,
      bridge,
      manager: () => true,
      canPopup: () => POPUP_ROUTES.has(currentRoute())
        && !document.querySelector('[aria-modal="true"], [data-pdv-first-use-guide="true"]')
    });
    return () => {
      window.clearInterval(finder);
      window.removeEventListener("resize", place);
      observer.disconnect();
      notices.stop();
      host.remove();
    };
  }, []);
  return null;
}
