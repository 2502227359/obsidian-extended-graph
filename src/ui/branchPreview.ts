import { Component } from "obsidian";
import { ExtendedGraphInstances, type GraphInstances } from "../pluginInstances";
import type { BranchEdge, NeighborBranch } from "../relations/neighbors";
import type { HoverBranchVisualStyle } from "../settings/settings";
import { PreviewLayer } from "../graph/previewLayer";
import type { PreviewCallbacks } from "../graph/previewLayer";
import { nodeLabel } from "./nodeLabels";
import { pathParse } from "../helpers/path";
import { PreviewLayout } from "./previewLayout";

export type { PreviewCallbacks, PreviewRegion } from "../graph/previewLayer";

interface Point {
    x: number;
    y: number;
}

interface PreviewState {
    page: number;
    pages: number;
    retained: boolean;
}

type ViewMode = "map" | "list";
type DirectionFilter = "all" | "out" | "in";
type NodeDirection = "both" | "out" | "in" | "other";

const AUTO_LIST_THRESHOLD = 8;
const SVG_WIDTH = 340;
const SVG_HEIGHT = 244;
const SVG_CX = 170;
const SVG_CY = 122;

/** 与主图临时层共享数据的局部关系浮窗（支持重构小图与结构化列表双视图）。 */
export class BranchPreviewView extends Component {
    private readonly layer: PreviewLayer;
    private readonly layoutManager: PreviewLayout;
    private root?: HTMLDivElement;
    private svg?: SVGSVGElement;
    private listEl?: HTMLDivElement;
    private branch?: NeighborBranch;
    private trail: string[] = [];
    private trailEdges: BranchEdge[] = [];
    private includeSources = false;
    private page = 1;
    private pages = 1;
    private retained = false;
    private alpha = 0;
    private placementKey = "";
    private titleExpanded = false;
    private titleWidth = 0;
    private name?: HTMLDivElement;
    private titleToggle?: HTMLButtonElement;
    private manualViewMode?: ViewMode;
    private listFilter: DirectionFilter = "all";
    private highlightedPath?: string;

    constructor(private readonly instances: GraphInstances, private readonly callbacks: PreviewCallbacks) {
        super();
        this.layer = new PreviewLayer(instances, callbacks);
        this.layoutManager = this.addChild(new PreviewLayout(instances, callbacks));
    }

    override onload(): void {
        this.ensureRoot();
    }

    show(branch: NeighborBranch, trail: string[], trailEdges: BranchEdge[], includeSources: boolean, state: PreviewState): void {
        if (this.branch?.anchor !== branch.anchor) {
            this.titleExpanded = false;
            this.listFilter = "all";
            this.highlightedPath = undefined;
        }
        this.branch = branch;
        this.trail = [...trail];
        this.trailEdges = [...trailEdges];
        this.includeSources = includeSources;
        this.page = state.page;
        this.pages = state.pages;
        this.retained = state.retained;
        this.ensureRoot();
        this.renderPanel();
        this.layer.show(branch, trail, trailEdges);
        if (this.root) {
            this.root.hidden = false;
            this.root.style.opacity = String(this.alpha);
            this.root.style.pointerEvents = "auto";
            this.root.classList.add("is-visible");
        }
    }

    frame(alpha: number): void {
        const value = Math.max(0, Math.min(1, alpha));
        this.alpha = value;
        this.layer.frame(value);
        if (this.root) {
            this.root.style.opacity = String(value);
            this.root.style.pointerEvents = value > 0.01 ? "auto" : "none";
            this.positionPanel();
            this.updateTitleOverflow();
        }
    }

    highlight(path?: string): void {
        if (this.highlightedPath === path) return;
        this.highlightedPath = path;
        this.layer.setHighlight(path);
        this.applyHighlightDom();
    }

    onCSSChange(): void {
        this.layer.onCSSChange();
        if (this.root && this.branch && !this.root.hidden) {
            this.root.dataset.visualStyle = this.visualStyle();
            this.renderPanel();
        }
    }

    hitNode(event: MouseEvent): { path: string; edge?: BranchEdge } | undefined {
        return this.layer.hitNode(event);
    }

    hitCoreNode(event: MouseEvent): boolean {
        return this.layer.hitCoreNode(event);
    }

    moveNode(path: string, from: MouseEvent, to: MouseEvent): void {
        this.layer.moveNode(path, from, to);
    }

    hitEdge(event: MouseEvent): BranchEdge | undefined {
        return this.layer.hitEdge(event);
    }

    clear(): void {
        this.layoutManager.cancelDrag();
        this.restoreRelationsHeight();
        this.layer.clear();
        this.branch = undefined;
        this.trail = [];
        this.trailEdges = [];
        this.page = 1;
        this.pages = 1;
        this.retained = false;
        this.highlightedPath = undefined;
        this.listFilter = "all";
        if (this.root) {
            this.root.hidden = true;
            this.root.style.opacity = "0";
            this.root.style.pointerEvents = "none";
            this.root.classList.remove("is-visible");
            this.empty(this.root);
        }
        this.svg = undefined;
        this.listEl = undefined;
        this.alpha = 0;
        this.placementKey = "";
    }

    override onunload(): void {
        this.clear();
        this.root?.remove();
        this.root = undefined;
    }

    private ensureRoot(): void {
        if (this.root) return;
        this.root = document.createElement("div");
        this.root.className = "eg-branch-preview";
        this.root.hidden = true;
        this.root.setAttribute("role", "region");
        this.root.setAttribute("aria-label", "悬浮关联预览");
        this.root.addEventListener("pointerenter", () => this.callbacks.hold("mini"));
        this.root.addEventListener("pointerleave", () => {
            this.highlight(undefined);
            if (this.layoutManager.dragging) return;
            if (!this.root?.contains(this.root.ownerDocument.activeElement)) this.callbacks.leave("mini");
        });
        this.root.addEventListener("focusin", () => this.callbacks.hold("mini"));
        this.root.addEventListener("focusout", event => {
            const next = event.relatedTarget as Node | null;
            if (!(next?.nodeType && this.root?.contains(next)) && !this.root?.matches(":hover")) {
                this.highlight(undefined);
                this.callbacks.leave("mini");
            }
        });
        this.root.addEventListener("keydown", event => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            this.closeAndRestoreFocus();
        });
        this.root.addEventListener("pointerdown", event => event.stopPropagation());
        this.root.addEventListener("contextmenu", event => event.stopPropagation());
        this.instances.view.contentEl.appendChild(this.root);
        this.layoutManager.attach(this.root);
    }

    private closeAndRestoreFocus(): void {
        const focused = !!this.root?.contains(this.root.ownerDocument.activeElement);
        this.callbacks.close();
        if (focused) {
            const toggle = this.instances.view.contentEl.querySelector<HTMLElement>(".eg-hover-branches-toggle");
            const target = toggle?.offsetWidth ? toggle : this.instances.renderer.interactiveEl;
            target.focus();
        }
    }

    private renderPanel(): void {
        if (!this.root || !this.branch) return;
        this.empty(this.root);
        this.svg = undefined;
        this.listEl = undefined;

        const mode = this.activeViewMode();
        const style = this.visualStyle();
        const neighborCount = Math.max(0, this.branch.nodes.length - 1);

        this.root.hidden = false;
        this.root.dataset.anchor = this.branch.anchor;
        this.root.dataset.total = String(this.branch.total);
        this.root.dataset.hidden = String(this.branch.hidden);
        this.root.dataset.includeSources = String(this.includeSources);
        this.root.dataset.page = String(this.page);
        this.root.dataset.pages = String(this.pages);
        this.root.dataset.retained = String(this.retained);
        this.root.dataset.viewMode = mode;
        this.root.dataset.visualStyle = style;
        this.root.classList.toggle("is-dense", neighborCount > AUTO_LIST_THRESHOLD);

        this.renderHeader(mode);
        this.renderTrail();
        this.renderTitle();

        const body = this.root.createDiv({ cls: "eg-branch-preview-body" });
        if (mode === "map") {
            this.svg = this.createSvg();
            body.appendChild(this.svg);
            this.renderSvgNodes();
            if (neighborCount > AUTO_LIST_THRESHOLD) {
                const tip = body.createDiv({ cls: "eg-branch-preview-dense-tip" });
                tip.createSpan({ text: `当前共 ${neighborCount} 个关联，` });
                const btn = tip.createEl("button", { cls: "eg-branch-preview-link-btn", text: "切换列表查看更清晰", attr: { type: "button" } });
                btn.addEventListener("click", () => this.switchViewMode("list"));
            }
        } else {
            this.renderListView(body);
        }

        this.renderControls(mode);
        this.applyHighlightDom();
    }

    private renderHeader(mode: ViewMode): void {
        if (!this.root) return;
        const header = this.root.createDiv({ cls: "eg-branch-preview-header" });
        header.addEventListener("pointerdown", event => this.layoutManager.startDrag(event));

        const left = header.createDiv({ cls: "eg-branch-preview-header-left" });
        left.appendChild(this.createGripIcon());
        left.createEl("strong", { text: "关联预览" });
        left.createDiv({ cls: "eg-branch-preview-count", text: this.countText() });

        const right = header.createDiv({ cls: "eg-branch-preview-header-right" });
        const switcher = right.createDiv({ cls: "eg-branch-preview-view-switch", attr: { role: "group", "aria-label": "切换预览视图" } });

        const mapBtn = switcher.createEl("button", {
            cls: `eg-branch-preview-view-btn${mode === "map" ? " is-active" : ""}`,
            attr: { type: "button", "data-view": "map", "aria-label": "关系小图", "aria-pressed": String(mode === "map"), title: "关系小图" },
        });
        mapBtn.appendChild(this.createMapIcon());
        mapBtn.addEventListener("click", () => this.switchViewMode("map"));

        const listBtn = switcher.createEl("button", {
            cls: `eg-branch-preview-view-btn${mode === "list" ? " is-active" : ""}`,
            attr: { type: "button", "data-view": "list", "aria-label": "关联列表", "aria-pressed": String(mode === "list"), title: "关联列表" },
        });
        listBtn.appendChild(this.createListIcon());
        listBtn.addEventListener("click", () => this.switchViewMode("list"));

        const closeBtn = right.createEl("button", {
            cls: "eg-branch-preview-close",
            attr: { type: "button", "aria-label": "收起关联预览", title: "收起 (Esc)" },
        });
        closeBtn.appendChild(this.createCloseIcon());
        closeBtn.addEventListener("click", () => this.closeAndRestoreFocus());
    }

    private switchViewMode(mode: ViewMode): void {
        if (this.activeViewMode() === mode && this.manualViewMode === mode) return;
        this.manualViewMode = mode;
        this.renderPanel();
        this.instances.renderer.changed();
    }

    private renderTrail(): void {
        if (!this.root || !this.branch) return;
        const paths = this.trail.filter(path => path !== this.branch!.anchor);
        if (!paths.length) return;
        const trailEl = this.root.createDiv({ cls: "eg-branch-preview-trail", attr: { "aria-label": "探索路径，点击返回祖先" } });
        paths.forEach((path, index) => {
            if (index > 0) trailEl.createSpan({ cls: "eg-branch-preview-trail-sep", text: "›" });
            const button = trailEl.createEl("button", { cls: "eg-branch-preview-trail-path", text: this.displayName(path, 14) });
            button.type = "button";
            button.dataset.path = path;
            button.title = path;
            button.dataset.trailIndex = String(index);
            button.addEventListener("click", event => {
                event.preventDefault();
                this.callbacks.enter(path, event, "mini");
            });
        });
        trailEl.createSpan({ cls: "eg-branch-preview-trail-sep", text: "› 当前" });
    }

    private renderTitle(): void {
        if (!this.root || !this.branch) return;
        const parsed = pathParse(this.branch.anchor);
        const title = this.root.createDiv({ cls: "eg-branch-preview-title" });
        this.name = title.createDiv({ cls: "eg-branch-preview-name", text: parsed.basename });
        this.name.title = this.branch.anchor;
        this.name.classList.toggle("is-expanded", this.titleExpanded);

        const meta = title.createDiv({ cls: "eg-branch-preview-title-meta" });
        const folderText = this.formatFolder(this.branch.anchor);
        const folder = meta.createDiv({ cls: "eg-branch-preview-folder", text: folderText });
        folder.title = folderText;

        this.titleToggle = meta.createEl("button", {
            cls: "eg-branch-preview-title-toggle", text: this.titleExpanded ? "收起全文" : "展开全文",
            attr: { type: "button", "aria-expanded": String(this.titleExpanded) },
        });
        this.titleToggle.hidden = true;
        this.titleWidth = 0;
        this.titleToggle.addEventListener("click", () => {
            this.titleExpanded = !this.titleExpanded;
            this.name!.classList.toggle("is-expanded", this.titleExpanded);
            this.titleToggle!.setAttribute("aria-expanded", String(this.titleExpanded));
            this.titleToggle!.setText(this.titleExpanded ? "收起全文" : "展开全文");
            this.titleWidth = 0;
            this.instances.renderer.changed();
        });
    }

    private updateTitleOverflow(): void {
        if (!this.name || !this.titleToggle || this.name.clientWidth === this.titleWidth) return;
        this.titleWidth = this.name.clientWidth;
        this.titleToggle.hidden = !this.titleExpanded && this.name.scrollHeight <= this.name.clientHeight + 1;
    }

    private createSvg(): SVGSVGElement {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.classList.add("eg-branch-preview-svg");
        svg.setAttribute("viewBox", `0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`);
        svg.setAttribute("role", "img");
        svg.setAttribute("aria-label", "局部关联图");
        const defs = document.createElementNS(svg.namespaceURI, "defs");
        const leafId = this.instances.view.leaf.id;
        defs.appendChild(this.createArrowMarker(svg.namespaceURI!, `eg-preview-arrow-${leafId}`, "eg-branch-preview-arrow-out"));
        defs.appendChild(this.createArrowMarker(svg.namespaceURI!, `eg-preview-arrow-in-${leafId}`, "eg-branch-preview-arrow-in"));
        defs.appendChild(this.createArrowMarker(svg.namespaceURI!, `eg-preview-arrow-hi-${leafId}`, "eg-branch-preview-arrow-hi"));
        svg.appendChild(defs);
        return svg;
    }

    private createArrowMarker(ns: string, id: string, cls: string): SVGMarkerElement {
        const marker = document.createElementNS(ns, "marker") as SVGMarkerElement;
        marker.setAttribute("id", id);
        marker.setAttribute("viewBox", "0 0 10 10");
        marker.setAttribute("refX", "9");
        marker.setAttribute("refY", "5");
        marker.setAttribute("markerWidth", "6");
        marker.setAttribute("markerHeight", "6");
        marker.setAttribute("orient", "auto");
        const arrow = document.createElementNS(ns, "path");
        arrow.setAttribute("class", cls);
        arrow.setAttribute("d", "M 1 1.5 L 9.5 5 L 1 8.5 Z");
        marker.appendChild(arrow);
        return marker;
    }

    private renderSvgNodes(): void {
        if (!this.svg || !this.branch) return;
        const paths = this.uniquePaths([...this.trail, ...this.branch.nodes]);
        const positions = this.layout(paths);
        const allEdges = this.uniqueEdges([...this.trailEdges, ...this.branch.edges]);
        const edgeKeys = new Set(allEdges.map(edge => `${edge.source}\u0000${edge.target}`));
        const trailKeys = new Set(this.trailEdges.map(edge => `${edge.source}\u0000${edge.target}`));
        const dense = Math.max(0, paths.length - 1) > AUTO_LIST_THRESHOLD;
        const leafId = this.instances.view.leaf.id;

        for (const edge of allEdges) {
            const source = positions.get(edge.source);
            const target = positions.get(edge.target);
            if (!source || !target) continue;
            const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
            line.classList.add("eg-branch-preview-edge");
            line.dataset.source = edge.source;
            line.dataset.target = edge.target;

            const isTrail = trailKeys.has(`${edge.source}\u0000${edge.target}`);
            const isOutgoing = edge.source === this.branch.anchor;
            const isIncoming = edge.target === this.branch.anchor;
            const isReverse = edgeKeys.has(`${edge.target}\u0000${edge.source}`);
            const isGhostEdge = !this.isCoreNode(edge.source) || !this.isCoreNode(edge.target);

            line.classList.toggle("is-trail", isTrail);
            line.classList.toggle("is-outgoing", isOutgoing);
            line.classList.toggle("is-incoming", isIncoming && !isOutgoing);
            line.classList.toggle("is-bidirectional", isReverse);
            line.classList.toggle("is-ghost-edge", isGhostEdge);

            const markerId = isIncoming && !isOutgoing && !isTrail ? `eg-preview-arrow-in-${leafId}` : `eg-preview-arrow-${leafId}`;
            line.setAttribute("marker-end", `url(#${markerId})`);
            line.dataset.defaultMarker = markerId;

            const sourceR = edge.source === this.branch.anchor ? 10 : (dense ? 7 : 8.5);
            const targetR = edge.target === this.branch.anchor ? 10 : (dense ? 7 : 8.5);
            this.setClippedLine(line, source, target, sourceR + 2, targetR + 3, isReverse ? 2.4 : 0);

            line.addEventListener("contextmenu", event => {
                event.preventDefault();
                this.callbacks.relations(edge.source, edge.target);
            });
            this.svg.appendChild(line);
        }

        // 先画邻居，再画中心锚点保证中心清晰置顶
        for (const path of paths) {
            if (path !== this.branch.anchor) this.renderSvgNode(path, positions.get(path), dense);
        }
        if (positions.has(this.branch.anchor)) {
            this.renderSvgNode(this.branch.anchor, positions.get(this.branch.anchor), dense);
        }
    }

    private renderSvgNode(path: string, position: Point | undefined, dense: boolean): void {
        if (!this.svg || !position || !this.branch) return;
        const isAnchor = path === this.branch.anchor;
        const isCore = this.isCoreNode(path);
        const dir = this.directionOf(path);

        const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
        group.classList.add("eg-branch-preview-node");
        group.classList.toggle("is-anchor", isAnchor);
        group.classList.toggle("is-in-graph", isCore);
        group.classList.toggle("is-ghost", !isCore);
        group.classList.toggle("is-trail-node", !isAnchor && this.trail.includes(path));
        group.classList.toggle("is-incoming-only", !isAnchor && dir === "in");
        group.classList.toggle("is-outgoing", !isAnchor && (dir === "out" || dir === "both"));
        group.classList.toggle("is-bidirectional", !isAnchor && dir === "both");

        group.dataset.path = path;
        group.setAttribute("tabindex", "0");
        group.setAttribute("role", "button");
        group.setAttribute("aria-label", path);
        group.setAttribute("transform", `translate(${position.x.toFixed(1)} ${position.y.toFixed(1)})`);

        const title = document.createElementNS("http://www.w3.org/2000/svg", "title");
        title.textContent = isAnchor ? path : `${this.directionLabel(dir)} · ${path}`;
        group.appendChild(title);

        if (isAnchor) {
            const halo = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            halo.classList.add("eg-branch-preview-anchor-halo");
            halo.setAttribute("r", "15");
            group.appendChild(halo);

            const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            circle.classList.add("eg-branch-preview-circle");
            circle.setAttribute("r", "9.5");
            group.appendChild(circle);

            const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            dot.classList.add("eg-branch-preview-anchor-dot");
            dot.setAttribute("r", "3.2");
            group.appendChild(dot);
        } else {
            const halo = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            halo.classList.add("eg-branch-preview-node-halo");
            halo.setAttribute("r", dense ? "11.5" : "13");
            group.appendChild(halo);

            const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            circle.classList.add("eg-branch-preview-circle");
            circle.setAttribute("r", dense ? "7" : "8.5");
            group.appendChild(circle);

            if (!isCore) {
                const core = document.createElementNS("http://www.w3.org/2000/svg", "circle");
                core.classList.add("eg-branch-preview-ghost-core");
                core.setAttribute("r", dense ? "3.2" : "3.8");
                group.appendChild(core);
            }

            group.appendChild(this.createOuterLabel(path, position, dense));
        }

        this.bindSvgNode(group, path);
        this.svg.appendChild(group);
    }

    /** 将标签严格置于圆圈外侧，按象限自动对齐，彻底杜绝文字压圈和横向溢出。 */
    private createOuterLabel(path: string, position: Point, dense: boolean): SVGTextElement {
        const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
        label.classList.add("eg-branch-preview-label");

        const dx = position.x - SVG_CX;
        const dy = position.y - SVG_CY;
        const dist = Math.hypot(dx, dy) || 1;
        const cos = dx / dist;
        const sin = dy / dist;
        const pad = dense ? 10 : 12;

        let anchor: "start" | "middle" | "end" = "middle";
        let x = 0;
        let y = 0;
        let maxChars = 12;

        if (Math.abs(cos) < 0.28) {
            anchor = "middle";
            x = 0;
            y = sin < 0 ? -(pad + 2) : pad + 9;
            maxChars = dense ? 10 : 14;
        } else if (cos > 0) {
            anchor = "start";
            x = pad;
            y = 4;
            const avail = Math.max(46, SVG_WIDTH - (position.x + pad) - 4);
            maxChars = Math.max(5, Math.min(11, Math.floor(avail / 10)));
        } else {
            anchor = "end";
            x = -pad;
            y = 4;
            const avail = Math.max(46, (position.x - pad) - 4);
            maxChars = Math.max(5, Math.min(11, Math.floor(avail / 10)));
        }

        label.setAttribute("text-anchor", anchor);
        label.setAttribute("x", String(x));
        label.setAttribute("y", String(y));
        label.textContent = this.displayName(path, maxChars);
        return label;
    }

    private bindSvgNode(group: SVGGElement, path: string): void {
        const isAnchor = path === this.branch?.anchor;
        group.addEventListener("pointerenter", event => {
            if (!isAnchor) this.highlight(path);
            this.callbacks.enter(path, event, "mini");
        });
        group.addEventListener("pointerleave", () => {
            if (this.highlightedPath === path) this.highlight(undefined);
        });
        group.addEventListener("focus", () => {
            if (!isAnchor) this.highlight(path);
        });
        group.addEventListener("blur", () => {
            if (this.highlightedPath === path) this.highlight(undefined);
        });
        group.addEventListener("click", event => {
            if (event.button !== 0) return;
            this.callbacks.open(path, event);
        });
        group.addEventListener("contextmenu", event => {
            event.preventDefault();
            const edge = this.getRelationEdge(path);
            if (edge) this.callbacks.relations(edge.source, edge.target);
        });
        group.addEventListener("keydown", event => {
            if (!["Enter", " "].includes(event.key)) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.repeat) return;
            const bounds = group.getBoundingClientRect();
            this.callbacks.open(path, new MouseEvent("click", {
                button: 0, clientX: bounds.left + bounds.width / 2, clientY: bounds.top + bounds.height / 2,
                altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey,
            }));
        });
    }

    private renderListView(parent: HTMLElement): void {
        if (!this.branch) return;
        const neighbors = this.branch.nodes.filter(path => path !== this.branch!.anchor);
        const outCount = neighbors.filter(path => {
            const dir = this.directionOf(path);
            return dir === "out" || dir === "both";
        }).length;
        const inCount = neighbors.filter(path => {
            const dir = this.directionOf(path);
            return dir === "in" || dir === "both";
        }).length;

        if (neighbors.length > 1 && outCount > 0 && inCount > 0) {
            const filters = parent.createDiv({ cls: "eg-branch-preview-filters", attr: { role: "group", "aria-label": "按方向筛选" } });
            const items: Array<[DirectionFilter, string]> = [
                ["all", `全部 ${neighbors.length}`],
                ["out", `引出 → ${outCount}`],
                ["in", `引入 ← ${inCount}`],
            ];
            for (const [key, label] of items) {
                const btn = filters.createEl("button", {
                    cls: `eg-branch-preview-filter${this.listFilter === key ? " is-active" : ""}`,
                    text: label,
                    attr: { type: "button", "aria-pressed": String(this.listFilter === key) },
                });
                btn.addEventListener("click", () => {
                    if (this.listFilter === key) return;
                    this.listFilter = key;
                    this.renderPanel();
                });
            }
        } else {
            this.listFilter = "all";
        }

        const list = parent.createDiv({ cls: "eg-branch-preview-list", attr: { role: "list" } });
        this.listEl = list;

        const filtered = neighbors.filter(path => {
            if (this.listFilter === "all") return true;
            const dir = this.directionOf(path);
            return this.listFilter === "out" ? (dir === "out" || dir === "both") : (dir === "in" || dir === "both");
        });

        if (!filtered.length) {
            list.createDiv({ cls: "eg-branch-preview-empty", text: "当前筛选下暂无关联节点" });
            return;
        }

        for (const path of filtered) {
            this.renderListRow(list, path);
        }
    }

    private renderListRow(parent: HTMLElement, path: string): void {
        const isCore = this.isCoreNode(path);
        const dir = this.directionOf(path);
        const parsed = pathParse(path);
        const folderText = this.formatFolder(path);
        const edge = this.getRelationEdge(path);

        const row = parent.createDiv({
            cls: "eg-branch-preview-row",
            attr: { role: "listitem", tabindex: "0", "aria-label": path },
        });
        row.dataset.path = path;
        row.classList.toggle("is-in-graph", isCore);
        row.classList.toggle("is-ghost", !isCore);
        row.classList.toggle("is-incoming-only", dir === "in");

        const dot = row.createSpan({ cls: `eg-branch-preview-dot ${isCore ? "is-in-graph" : "is-ghost"}${dir === "in" ? " is-incoming-only" : ""}` });
        dot.title = isCore ? "已在当前主图中" : "图外新发现节点";

        const main = row.createDiv({ cls: "eg-branch-preview-row-main" });
        const titleEl = main.createDiv({ cls: "eg-branch-preview-row-name", text: parsed.basename });
        titleEl.title = path;

        const meta = main.createDiv({ cls: "eg-branch-preview-row-meta" });
        const dirEl = meta.createSpan({ cls: `eg-branch-preview-dir is-${dir}`, text: this.directionLabel(dir) });
        dirEl.title = this.directionLabel(dir);
        if (!isCore) meta.createSpan({ cls: "eg-branch-preview-badge", text: "图外" });
        if (folderText) {
            const folder = meta.createSpan({ cls: "eg-branch-preview-row-folder", text: folderText });
            folder.title = folderText;
        }

        const actions = row.createDiv({ cls: "eg-branch-preview-row-actions" });
        if (edge) {
            const quoteBtn = actions.createEl("button", {
                cls: "eg-branch-preview-row-btn is-quote",
                attr: { type: "button", "data-row-action": "relations", "aria-label": "查看引用原文", title: "查看引用原文" },
            });
            quoteBtn.appendChild(this.createQuoteIcon());
            quoteBtn.addEventListener("click", event => {
                event.preventDefault();
                event.stopPropagation();
                this.callbacks.relations(edge.source, edge.target);
            });
        }

        const drillBtn = actions.createEl("button", {
            cls: "eg-branch-preview-row-btn is-drill",
            attr: { type: "button", "data-row-action": "explore", "aria-label": `深入探索 ${parsed.basename}`, title: "深入探索下一层关联" },
        });
        drillBtn.createSpan({ text: "深入" });
        drillBtn.appendChild(this.createChevronIcon());
        drillBtn.addEventListener("click", event => {
            event.preventDefault();
            event.stopPropagation();
            this.callbacks.explore(path);
        });

        row.addEventListener("pointerenter", () => this.highlight(path));
        row.addEventListener("pointerleave", () => {
            if (this.highlightedPath === path) this.highlight(undefined);
        });
        row.addEventListener("focus", () => this.highlight(path));
        row.addEventListener("blur", () => {
            if (this.highlightedPath === path) this.highlight(undefined);
        });
        row.addEventListener("click", event => {
            if (event.button !== 0 || (event.target as Element).closest(".eg-branch-preview-row-btn")) return;
            this.callbacks.open(path, event);
        });
        row.addEventListener("contextmenu", event => {
            event.preventDefault();
            if (edge) this.callbacks.relations(edge.source, edge.target);
        });
        row.addEventListener("keydown", event => {
            if (event.key === "ArrowRight") {
                event.preventDefault();
                event.stopPropagation();
                this.callbacks.explore(path);
                return;
            }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const sibling = event.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling;
                if (sibling instanceof HTMLElement) sibling.focus();
                return;
            }
            if (!["Enter", " "].includes(event.key)) return;
            if ((event.target as Element).closest(".eg-branch-preview-row-btn")) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.repeat) return;
            const bounds = row.getBoundingClientRect();
            this.callbacks.open(path, new MouseEvent("click", {
                button: 0, clientX: bounds.left + bounds.width / 2, clientY: bounds.top + bounds.height / 2,
                altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey,
            }));
        });
    }

    private renderControls(mode: ViewMode): void {
        if (!this.root || !this.branch) return;
        const footer = this.root.createDiv({ cls: "eg-branch-preview-controls" });
        const row = footer.createDiv({ cls: "eg-branch-preview-footer-row" });
        const left = row.createDiv({ cls: "eg-branch-preview-footer-left" });

        const sourceText = this.includeSources
            ? "隐藏来源"
            : (this.branch.hidden > 0 ? `含来源 (+${this.branch.hidden})` : "显示来源");
        const srcBtn = this.addButton(left, sourceText, "sources", () => this.callbacks.toggleSources());
        srcBtn.classList.toggle("is-active", this.includeSources);

        if (this.pages > 1) {
            const pager = left.createDiv({ cls: "eg-branch-preview-pager" });
            this.addButton(pager, "‹", "page-prev", () => this.callbacks.page(-1), this.page <= 1, "上一批");
            const indicator = pager.createDiv({ cls: "eg-branch-preview-page", text: `${this.page} / ${this.pages}` });
            indicator.dataset.pageIndicator = "true";
            this.addButton(pager, "›", "page-next", () => this.callbacks.page(1), this.page >= this.pages, "下一批");
        }

        const retainBtn = this.addButton(
            row,
            this.retained ? "✓ 已保留" : "+ 保留这一层",
            "retain",
            () => this.callbacks.retain(),
            this.retained,
        );
        retainBtn.classList.add(this.retained ? "is-retained" : "mod-primary");

        const hintText = mode === "map"
            ? "悬停节点深入下层 · 右键查引用 · Alt+点击定位"
            : "悬停联动主图 · 点击「深入」下钻 · Alt+点击定位";
        footer.createDiv({ cls: "eg-branch-preview-hint", text: hintText });
    }

    private addButton(
        parent: HTMLElement,
        text: string,
        action: string,
        callback: () => void,
        disabled = false,
        ariaLabel?: string,
    ): HTMLButtonElement {
        const button = parent.createEl("button", { cls: "eg-branch-preview-action", text });
        button.type = "button";
        button.dataset.action = action;
        button.disabled = disabled;
        button.setAttribute("aria-disabled", String(disabled));
        if (ariaLabel) {
            button.setAttribute("aria-label", ariaLabel);
            button.title = ariaLabel;
        }
        button.addEventListener("click", event => {
            event.preventDefault();
            callback();
        });
        return button;
    }

    private applyHighlightDom(): void {
        const target = this.highlightedPath;
        const leafId = this.instances.view.leaf.id;
        if (this.svg) {
            this.svg.classList.toggle("has-highlight", !!target);
            this.svg.querySelectorAll<SVGGElement>("g.eg-branch-preview-node").forEach(node => {
                node.classList.toggle("is-highlighted", !!target && node.dataset.path === target);
            });
            this.svg.querySelectorAll<SVGLineElement>("line.eg-branch-preview-edge").forEach(line => {
                const hit = !!target && (line.dataset.source === target || line.dataset.target === target);
                line.classList.toggle("is-highlighted", hit);
                const markerId = hit ? `eg-preview-arrow-hi-${leafId}` : (line.dataset.defaultMarker ?? `eg-preview-arrow-${leafId}`);
                line.setAttribute("marker-end", `url(#${markerId})`);
            });
        }
        if (this.listEl) {
            this.listEl.querySelectorAll<HTMLElement>(".eg-branch-preview-row").forEach(row => {
                row.classList.toggle("is-highlighted", !!target && row.dataset.path === target);
            });
        }
    }

    private layout(paths: string[]): Map<string, Point> {
        const positions = new Map<string, Point>();
        const anchor = this.branch?.anchor ?? paths[0];
        if (anchor) positions.set(anchor, { x: SVG_CX, y: SVG_CY });
        const others = paths.filter(path => path !== anchor);
        const dense = others.length > AUTO_LIST_THRESHOLD;
        const radius = dense ? 56 : Math.min(68, Math.max(54, 42 + others.length * 3.5));
        others.forEach((path, index) => {
            const angle = -Math.PI / 2 + (Math.PI * 2 * index) / Math.max(1, others.length);
            const r = dense ? (index % 2 === 0 ? 54 : 84) : radius;
            positions.set(path, { x: SVG_CX + Math.cos(angle) * r, y: SVG_CY + Math.sin(angle) * r });
        });
        return positions;
    }

    getRelationEdge(path: string): BranchEdge | undefined {
        const edges = this.uniqueEdges([...(this.trailEdges ?? []), ...(this.branch?.edges ?? [])]);
        return edges.find(edge => edge.source === this.branch?.anchor && edge.target === path)
            ?? edges.find(edge => edge.target === this.branch?.anchor && edge.source === path)
            ?? edges.find(edge => edge.source === path || edge.target === path);
    }

    private setClippedLine(
        line: SVGLineElement,
        source: Point,
        target: Point,
        startPad: number,
        endPad: number,
        normalOffset: number,
    ): void {
        const dx = target.x - source.x, dy = target.y - source.y;
        const dist = Math.hypot(dx, dy) || 1;
        const ux = dx / dist, uy = dy / dist;
        const nx = -uy * normalOffset, ny = ux * normalOffset;
        const x1 = source.x + ux * Math.min(startPad, dist * 0.4) + nx;
        const y1 = source.y + uy * Math.min(startPad, dist * 0.4) + ny;
        const x2 = target.x - ux * Math.min(endPad, dist * 0.4) + nx;
        const y2 = target.y - uy * Math.min(endPad, dist * 0.4) + ny;
        line.setAttribute("x1", x1.toFixed(1));
        line.setAttribute("y1", y1.toFixed(1));
        line.setAttribute("x2", x2.toFixed(1));
        line.setAttribute("y2", y2.toFixed(1));
    }

    private activeViewMode(): ViewMode {
        if (this.manualViewMode) return this.manualViewMode;
        const count = Math.max(0, (this.branch?.nodes.length ?? 1) - 1);
        return count > AUTO_LIST_THRESHOLD ? "list" : "map";
    }

    private visualStyle(): HoverBranchVisualStyle {
        return ExtendedGraphInstances.settings.hoverBranchVisualStyle === "dashed" ? "dashed" : "tone";
    }

    private isCoreNode(path: string): boolean {
        return this.instances.renderer.nodes.some(node => node.id === path);
    }

    private directionOf(path: string): NodeDirection {
        if (!this.branch) return "other";
        const anchor = this.branch.anchor;
        const edges = this.uniqueEdges([...this.trailEdges, ...this.branch.edges]);
        const out = edges.some(edge => edge.source === anchor && edge.target === path);
        const inc = edges.some(edge => edge.target === anchor && edge.source === path);
        if (out && inc) return "both";
        if (out) return "out";
        if (inc) return "in";
        return "other";
    }

    private directionLabel(dir: NodeDirection): string {
        if (dir === "both") return "↔ 双向";
        if (dir === "out") return "→ 引出";
        if (dir === "in") return "← 引入";
        return "· 关联";
    }

    private formatFolder(path: string): string {
        const normalized = path.replace(/\\/g, "/");
        const index = normalized.lastIndexOf("/");
        if (index <= 0) return "";
        return normalized.slice(0, index).split("/").join(" / ");
    }

    private countText(): string {
        if (!this.branch) return "";
        const visible = Math.max(0, this.branch.nodes.length - 1);
        const base = visible === this.branch.total ? `${this.branch.total} 个关联` : `${visible} / ${this.branch.total} 关联`;
        return this.branch.hidden > 0 ? `${base} · 藏源 ${this.branch.hidden}` : base;
    }

    private empty(element: HTMLElement): void {
        while (element.firstChild) element.removeChild(element.firstChild);
    }

    private uniquePaths(paths: string[]): string[] {
        return [...new Set(paths.filter(Boolean))];
    }

    private uniqueEdges(edges: BranchEdge[]): BranchEdge[] {
        const seen = new Set<string>();
        return edges.filter(edge => {
            const key = `${edge.source}\u0000${edge.target}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    }

    private displayName(path: string, maxLength = 12): string {
        return nodeLabel(path, this.uniquePaths([...this.trail, ...(this.branch?.nodes ?? [])]), maxLength);
    }

    private svgIcon(viewBox: string, content: string, size = 13): SVGSVGElement {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("width", String(size));
        svg.setAttribute("height", String(size));
        svg.setAttribute("viewBox", viewBox);
        svg.setAttribute("aria-hidden", "true");
        svg.innerHTML = content;
        return svg;
    }

    private createGripIcon(): SVGSVGElement {
        return this.svgIcon(
            "0 0 24 24",
            `<g fill="currentColor"><circle cx="9" cy="6" r="1.8"/><circle cx="15" cy="6" r="1.8"/><circle cx="9" cy="12" r="1.8"/><circle cx="15" cy="12" r="1.8"/><circle cx="9" cy="18" r="1.8"/><circle cx="15" cy="18" r="1.8"/></g>`,
            12,
        );
    }

    private createMapIcon(): SVGSVGElement {
        return this.svgIcon(
            "0 0 24 24",
            `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="12" cy="20" r="2"/><line x1="9.8" y1="10" x2="6.6" y2="7.4"/><line x1="14.2" y1="10" x2="17.4" y2="7.4"/><line x1="12" y1="15" x2="12" y2="18"/></g>`,
            13,
        );
    }

    private createListIcon(): SVGSVGElement {
        return this.svgIcon(
            "0 0 24 24",
            `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/><circle cx="4.5" cy="6" r="1.2" fill="currentColor"/><circle cx="4.5" cy="12" r="1.2" fill="currentColor"/><circle cx="4.5" cy="18" r="1.2" fill="currentColor"/></g>`,
            13,
        );
    }

    private createCloseIcon(): SVGSVGElement {
        return this.svgIcon(
            "0 0 24 24",
            `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></g>`,
            13,
        );
    }

    private createQuoteIcon(): SVGSVGElement {
        return this.svgIcon(
            "0 0 24 24",
            `<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.2-1 4-3 5"/><path d="M20 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.2-1 4-3 5"/></g>`,
            12,
        );
    }

    private createChevronIcon(): SVGSVGElement {
        return this.svgIcon(
            "0 0 24 24",
            `<polyline fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="9 18 15 12 9 6"/>`,
            11,
        );
    }

    private positionPanel(): void {
        if (!this.root || !this.branch || this.root.hidden) return;
        const bounds = this.instances.view.contentEl.getBoundingClientRect();
        const panel = this.instances.view.contentEl.querySelector<HTMLElement>(".eg-relations-panel");
        const blocker = panel?.getBoundingClientRect();
        const key = `${bounds.width}:${bounds.height}:${blocker?.left ?? 0}:${blocker?.width ?? 0}:${blocker?.height ?? 0}`;
        if (this.placementKey === key) {
            if (this.layoutManager.restorePosition()) return;
            const top = Number.parseFloat(this.root.style.top) || 12;
            const next = Math.min(top, Math.max(12, bounds.height - this.root.offsetHeight - 12));
            if (next !== top) this.root.style.top = `${next}px`;
            return;
        }
        if (panel && blocker && blocker.left - bounds.left - 24 < 260) {
            this.stackPanels(panel, bounds);
            this.placementKey = key;
            return;
        }
        this.root.classList.remove("is-stacked");
        this.root.style.removeProperty("max-height");
        this.restoreRelationsHeight();
        const width = Math.min(344, bounds.width - 88, blocker ? blocker.left - bounds.left - 24 : 344);
        this.root.style.width = `${Math.max(160, width)}px`;
        const height = Math.min(this.root.offsetHeight, bounds.height - 24);
        let left = bounds.width - width - 64;
        if (blocker) left = Math.min(left, blocker.left - bounds.left - width - 12);
        this.root.style.left = `${Math.max(12, Math.min(bounds.width - width - 12, left))}px`;
        this.root.style.top = `${Math.max(12, Math.min(bounds.height - height - 12, 52))}px`;
        this.layoutManager.restorePosition();
        this.placementKey = key;
    }

    private stackPanels(panel: HTMLElement, bounds: DOMRect): void {
        if (!this.root) return;
        const available = Math.max(120, bounds.height - 76);
        const height = Math.min(360, available * 0.5);
        this.root.classList.add("is-stacked");
        panel.style.maxHeight = `${available - height - 12}px`;
        const width = Math.min(420, Math.max(0, bounds.width - 24));
        this.root.style.width = `${width}px`;
        this.root.style.maxHeight = `${height}px`;
        this.root.style.left = `${Math.max(12, bounds.width - width - 12)}px`;
        this.root.style.top = `${panel.getBoundingClientRect().bottom - bounds.top + 12}px`;
    }

    private restoreRelationsHeight(): void {
        this.instances.view.contentEl.querySelector<HTMLElement>(".eg-relations-panel")?.style.removeProperty("max-height");
    }
}
