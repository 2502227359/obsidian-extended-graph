import { Component } from "obsidian";
import { ExtendedGraphInstances, type GraphInstances } from "../pluginInstances";
import type { BranchEdge, NeighborBranch } from "../relations/neighbors";
import type { HoverBranchVisualStyle } from "../settings/settings";
import { PreviewLayer } from "../graph/previewLayer";
import type { PreviewCallbacks } from "../graph/previewLayer";
import { nodeLabel } from "./nodeLabels";
import { pathParse } from "../helpers/path";
import { PreviewLayout, type ResizeEdge } from "./previewLayout";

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
const DEFAULT_SVG_WIDTH = 340;
const SVG_CY = 120;

/** 与主图临时层共享数据的局部关系浮窗（Apple 极简风双视图 + 自由缩放 + 自适应包围盒小图）。 */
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
    private svgWidth = DEFAULT_SVG_WIDTH;
    private resizeObserver?: ResizeObserver;
    private hadRelationsPanel = false;

    constructor(private readonly instances: GraphInstances, private readonly callbacks: PreviewCallbacks) {
        super();
        this.layer = new PreviewLayer(instances, callbacks);
        this.layoutManager = this.addChild(new PreviewLayout(instances, callbacks, () => this.onPanelResized()));
    }

    override onload(): void {
        this.ensureRoot();
        const win = this.instances.view.containerEl.win;
        const ResizeObs = (win as Window & typeof globalThis).ResizeObserver;
        if (typeof ResizeObs === "function") {
            const observer = new ResizeObs(() => {
                this.placementKey = "";
                if (this.root && !this.root.hidden && !this.layoutManager.active) {
                    this.positionPanel();
                    this.updateTitleOverflow();
                }
            });
            observer.observe(this.instances.view.contentEl);
            this.resizeObserver = observer;
        }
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
            this.positionPanel();
            this.updateTitleOverflow();
        }
    }

    frame(alpha: number): void {
        const value = Math.max(0, Math.min(1, alpha));
        this.alpha = value;
        this.layer.frame(value);
        if (this.root && !this.root.hidden) {
            this.root.style.opacity = String(value);
            this.root.style.pointerEvents = value > 0.01 ? "auto" : "none";
            if (!this.layoutManager.active) {
                const hasRelations = !!this.instances.view.contentEl.querySelector(".eg-relations-panel");
                if (hasRelations !== this.hadRelationsPanel || !this.placementKey) {
                    this.placementKey = "";
                    this.positionPanel();
                    this.updateTitleOverflow();
                }
            }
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
        this.resizeObserver?.disconnect();
        this.resizeObserver = undefined;
        this.clear();
        this.root?.remove();
        this.root = undefined;
    }

    private onPanelResized(): void {
        if (!this.root || !this.branch || this.root.hidden) return;
        this.titleWidth = 0;
        this.updateTitleOverflow();
        if (!this.layoutManager.hasCustomSize) {
            this.placementKey = "";
            this.positionPanel();
        }
        if (this.activeViewMode() === "map") {
            const currentW = Math.max(260, Math.round(this.root.clientWidth || DEFAULT_SVG_WIDTH));
            if (Math.abs(currentW - this.svgWidth) >= 20) {
                this.svgWidth = currentW;
                this.rerenderSvgOnly();
            }
        }
    }

    private rerenderSvgOnly(): void {
        if (!this.svg || !this.branch) return;
        const parent = this.svg.parentElement;
        if (!parent) return;
        const nextSvg = this.createSvg();
        parent.replaceChild(nextSvg, this.svg);
        this.svg = nextSvg;
        this.renderSvgNodes();
        this.applyHighlightDom();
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
            if (this.layoutManager.active) return;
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
        this.svgWidth = Math.max(260, Math.round((this.root.clientWidth || Number.parseFloat(this.root.style.width) || DEFAULT_SVG_WIDTH)));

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

        this.renderUnifiedHeader(mode);

        const body = this.root.createDiv({ cls: "eg-branch-preview-body" });
        if (mode === "map") {
            this.svg = this.createSvg();
            body.appendChild(this.svg);
            this.renderSvgNodes();
            if (neighborCount > AUTO_LIST_THRESHOLD) {
                const tip = body.createDiv({ cls: "eg-branch-preview-dense-tip" });
                tip.createSpan({ text: `当前共 ${neighborCount} 个关联，` });
                const btn = tip.createEl("button", { cls: "eg-branch-preview-link-btn", text: "切换列表查看", attr: { type: "button" } });
                btn.addEventListener("click", () => this.switchViewMode("list"));
            }
        } else {
            this.renderListView(body);
        }

        this.renderControls();
        this.renderResizeHandles();
        this.applyHighlightDom();
    }

    private renderResizeHandles(): void {
        if (!this.root) return;
        const edges: ResizeEdge[] = ["e", "w", "s", "se", "sw"];
        for (const edge of edges) {
            const handle = this.root.createDiv({
                cls: `eg-branch-preview-resize is-${edge}`,
                attr: {
                    "data-resize": edge,
                    "aria-hidden": "true",
                    title: edge === "se" ? "拖动调节大小，双击恢复默认" : "",
                },
            });
            handle.addEventListener("pointerdown", event => this.layoutManager.startResize(event, edge));
            handle.addEventListener("dblclick", event => {
                event.preventDefault();
                event.stopPropagation();
                this.layoutManager.resetSize();
            });
        }
    }

    /** 一体化极简顶区：隐形可拖动，标题直为主角，去除多余标题栏与硬分割线。 */
    private renderUnifiedHeader(mode: ViewMode): void {
        if (!this.root || !this.branch) return;
        const header = this.root.createDiv({ cls: "eg-branch-preview-header" });
        header.addEventListener("pointerdown", event => this.layoutManager.startDrag(event));

        this.renderTrail(header);

        const topRow = header.createDiv({ cls: "eg-branch-preview-top-row" });

        // 左侧：笔记完整标题 + 目录/数量副标题
        const title = topRow.createDiv({ cls: "eg-branch-preview-title" });
        const parsed = pathParse(this.branch.anchor);
        this.name = title.createDiv({ cls: "eg-branch-preview-name", text: parsed.basename });
        this.name.title = this.branch.anchor;
        this.name.classList.toggle("is-expanded", this.titleExpanded);

        const meta = title.createDiv({ cls: "eg-branch-preview-title-meta" });
        const folderText = this.formatFolder(this.branch.anchor);
        const subText = folderText ? `${folderText} · ${this.countText()}` : this.countText();
        const subEl = meta.createDiv({ cls: "eg-branch-preview-subtitle", text: subText });
        subEl.title = subText;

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

        // 右侧：Apple 药丸 Segmented Control + 极简无框关闭
        const right = topRow.createDiv({ cls: "eg-branch-preview-header-right" });
        const switcher = right.createDiv({ cls: "eg-branch-preview-view-switch", attr: { role: "group", "aria-label": "切换预览视图" } });

        const mapBtn = switcher.createEl("button", {
            cls: `eg-branch-preview-view-btn${mode === "map" ? " is-active" : ""}`,
            attr: { type: "button", "data-view": "map", "aria-label": "关系小图", "aria-pressed": String(mode === "map"), title: "关系小图（悬停自动下钻）" },
        });
        mapBtn.appendChild(this.createMapIcon());
        mapBtn.addEventListener("click", () => this.switchViewMode("map"));

        const listBtn = switcher.createEl("button", {
            cls: `eg-branch-preview-view-btn${mode === "list" ? " is-active" : ""}`,
            attr: { type: "button", "data-view": "list", "aria-label": "关联列表", "aria-pressed": String(mode === "list"), title: "关联列表（点击深入下钻）" },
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

    private renderTrail(parent: HTMLElement): void {
        if (!this.branch) return;
        const paths = this.trail.filter(path => path !== this.branch!.anchor);
        if (!paths.length) return;
        const trailEl = parent.createDiv({ cls: "eg-branch-preview-trail", attr: { "aria-label": "探索路径，点击返回祖先" } });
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
        trailEl.createSpan({ cls: "eg-branch-preview-trail-sep", text: "›" });
    }

    private updateTitleOverflow(): void {
        if (!this.name || !this.titleToggle || this.name.clientWidth === this.titleWidth) return;
        this.titleWidth = this.name.clientWidth;
        this.titleToggle.hidden = !this.titleExpanded && this.name.scrollHeight <= this.name.clientHeight + 1;
    }

    private createSvg(): SVGSVGElement {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.classList.add("eg-branch-preview-svg");
        svg.setAttribute("viewBox", `0 0 ${this.svgWidth} 160`);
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
        marker.setAttribute("markerWidth", "5.5");
        marker.setAttribute("markerHeight", "5.5");
        marker.setAttribute("orient", "auto");
        const arrow = document.createElementNS(ns, "path");
        arrow.setAttribute("class", cls);
        arrow.setAttribute("d", "M 1.2 1.8 L 9.5 5 L 1.2 8.2 Z");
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

        // 实时记录所有节点与外置标签的实际垂直范围，自适应裁切 viewBox 消除多余空白
        let minY = SVG_CY - 16;
        let maxY = SVG_CY + 16;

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

            const sourceR = edge.source === this.branch.anchor ? 8.5 : (dense ? 6 : 7);
            const targetR = edge.target === this.branch.anchor ? 8.5 : (dense ? 6 : 7);
            // 留出 5px 呼吸间隙，线段绝不撞死在圆点上
            this.setClippedLine(line, source, target, sourceR + 5, targetR + 6, isReverse ? 2.6 : 0);

            line.addEventListener("contextmenu", event => {
                event.preventDefault();
                this.callbacks.relations(edge.source, edge.target);
            });
            this.svg.appendChild(line);
        }

        for (const path of paths) {
            if (path === this.branch.anchor) continue;
            const pos = positions.get(path);
            if (!pos) continue;
            const bounds = this.renderSvgNode(path, pos, dense);
            minY = Math.min(minY, bounds.minY);
            maxY = Math.max(maxY, bounds.maxY);
        }
        if (positions.has(this.branch.anchor)) {
            const bounds = this.renderSvgNode(this.branch.anchor, positions.get(this.branch.anchor), dense);
            minY = Math.min(minY, bounds.minY);
            maxY = Math.max(maxY, bounds.maxY);
        }

        const padY = 14;
        const vbTop = Math.floor(minY - padY);
        const vbHeight = Math.max(92, Math.ceil(maxY - minY + padY * 2));
        this.svg.setAttribute("viewBox", `0 ${vbTop} ${this.svgWidth} ${vbHeight}`);
        this.svg.style.aspectRatio = `${this.svgWidth} / ${vbHeight}`;
    }

    private renderSvgNode(path: string, position: Point | undefined, dense: boolean): { minY: number; maxY: number } {
        if (!this.svg || !position || !this.branch) return { minY: SVG_CY, maxY: SVG_CY };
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

        let minY = position.y - 13;
        let maxY = position.y + 13;

        if (isAnchor) {
            // 纯粹饱满的主色实心点 + 单层柔光晕（无靶心抠白点）
            const halo = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            halo.classList.add("eg-branch-preview-anchor-halo");
            halo.setAttribute("r", "15.5");
            group.appendChild(halo);

            const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            circle.classList.add("eg-branch-preview-circle");
            circle.setAttribute("r", "8.5");
            group.appendChild(circle);

            minY = position.y - 16;
            maxY = position.y + 16;
        } else {
            const dotR = dense ? 6 : 7;
            const haloR = dense ? 10.5 : 12.5;

            const halo = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            halo.classList.add("eg-branch-preview-node-halo");
            halo.setAttribute("r", String(haloR));
            group.appendChild(halo);

            if (!isCore) {
                const ring = document.createElementNS("http://www.w3.org/2000/svg", "circle");
                ring.classList.add("eg-branch-preview-ghost-ring");
                ring.setAttribute("r", String(dotR + 3.5));
                group.appendChild(ring);
            }

            const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
            circle.classList.add("eg-branch-preview-circle");
            circle.setAttribute("r", String(dotR));
            group.appendChild(circle);

            const { el, labelTop, labelBottom } = this.createOuterLabel(path, position, dense);
            group.appendChild(el);
            minY = Math.min(position.y - haloR, position.y + labelTop);
            maxY = Math.max(position.y + haloR, position.y + labelBottom);
        }

        this.bindSvgNode(group, path);
        this.svg.appendChild(group);
        return { minY, maxY };
    }

    /** 将标签严格置于圆点外侧，按象限自动对齐，并返回精确垂直占用以便自适应裁切画布。 */
    private createOuterLabel(
        path: string,
        position: Point,
        dense: boolean,
    ): { el: SVGTextElement; labelTop: number; labelBottom: number } {
        const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
        label.classList.add("eg-branch-preview-label");

        const cx = this.svgWidth / 2;
        const dx = position.x - cx;
        const dy = position.y - SVG_CY;
        const dist = Math.hypot(dx, dy) || 1;
        const cos = dx / dist;
        const sin = dy / dist;
        const pad = dense ? 10.5 : 13;

        let anchor: "start" | "middle" | "end" = "middle";
        let x = 0;
        let y = 0;
        let maxChars = 12;
        let labelTop = -8;
        let labelBottom = 8;

        if (Math.abs(cos) < 0.28) {
            anchor = "middle";
            x = 0;
            if (sin < 0) {
                y = -(pad + 2);
                labelTop = y - 12;
                labelBottom = y + 2;
            } else {
                y = pad + 10;
                labelTop = y - 10;
                labelBottom = y + 4;
            }
            maxChars = dense ? 10 : Math.min(24, Math.max(14, Math.floor(this.svgWidth / 22)));
        } else if (cos > 0) {
            anchor = "start";
            x = pad;
            y = 4;
            const avail = Math.max(46, this.svgWidth - (position.x + pad) - 8);
            maxChars = Math.max(5, Math.min(22, Math.floor(avail / 10.5)));
        } else {
            anchor = "end";
            x = -pad;
            y = 4;
            const avail = Math.max(46, (position.x - pad) - 8);
            maxChars = Math.max(5, Math.min(22, Math.floor(avail / 10.5)));
        }

        label.setAttribute("text-anchor", anchor);
        label.setAttribute("x", String(x));
        label.setAttribute("y", String(y));
        label.textContent = this.displayName(path, maxChars);
        return { el: label, labelTop, labelBottom };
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
                ["out", `引出 ${outCount}`],
                ["in", `引入 ${inCount}`],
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

    private renderControls(): void {
        if (!this.root || !this.branch) return;
        const footer = this.root.createDiv({ cls: "eg-branch-preview-controls" });
        const row = footer.createDiv({ cls: "eg-branch-preview-footer-row" });
        const left = row.createDiv({ cls: "eg-branch-preview-footer-left" });

        const sourceText = this.includeSources
            ? "隐藏来源"
            : (this.branch.hidden > 0 ? `来源 +${this.branch.hidden}` : "显示来源");
        const srcBtn = this.addButton(left, sourceText, "sources", () => this.callbacks.toggleSources(), false, "切换是否包含来源关联");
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
            this.retained ? "已保留" : "保留这一层",
            "retain",
            () => this.callbacks.retain(),
            this.retained,
            this.retained ? "该层已保留到正式图谱" : "将当前层及探索路径加入正式图谱",
        );
        retainBtn.classList.add(this.retained ? "is-retained" : "mod-primary");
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
        const cx = this.svgWidth / 2;
        const anchor = this.branch?.anchor ?? paths[0];
        if (anchor) positions.set(anchor, { x: cx, y: SVG_CY });
        const others = paths.filter(path => path !== anchor);
        const dense = others.length > AUTO_LIST_THRESHOLD;
        const widthBonus = Math.max(0, Math.min(36, (this.svgWidth - DEFAULT_SVG_WIDTH) * 0.16));
        const radius = dense ? (54 + widthBonus * 0.6) : (Math.min(68, Math.max(54, 44 + others.length * 3.5)) + widthBonus);
        others.forEach((path, index) => {
            const angle = -Math.PI / 2 + (Math.PI * 2 * index) / Math.max(1, others.length);
            const r = dense ? (index % 2 === 0 ? 54 + widthBonus * 0.5 : 82 + widthBonus) : radius;
            positions.set(path, { x: cx + Math.cos(angle) * r, y: SVG_CY + Math.sin(angle) * r });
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

    private createMapIcon(): SVGSVGElement {
        return this.svgIcon(
            "0 0 24 24",
            `<g fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="2.8" fill="currentColor" stroke="none"/><circle cx="5.5" cy="6.5" r="2.1"/><circle cx="18.5" cy="6.5" r="2.1"/><circle cx="12" cy="19.5" r="2.1"/><line x1="9.6" y1="10" x2="7.2" y2="8"/><line x1="14.4" y1="10" x2="16.8" y2="8"/><line x1="12" y1="15" x2="12" y2="17.2"/></g>`,
            13,
        );
    }

    private createListIcon(): SVGSVGElement {
        return this.svgIcon(
            "0 0 24 24",
            `<g fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><line x1="9" y1="6.5" x2="19.5" y2="6.5"/><line x1="9" y1="12" x2="19.5" y2="12"/><line x1="9" y1="17.5" x2="19.5" y2="17.5"/><circle cx="4.8" cy="6.5" r="1.3" fill="currentColor" stroke="none"/><circle cx="4.8" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="4.8" cy="17.5" r="1.3" fill="currentColor" stroke="none"/></g>`,
            13,
        );
    }

    private createCloseIcon(): SVGSVGElement {
        return this.svgIcon(
            "0 0 24 24",
            `<g fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><line x1="17.5" y1="6.5" x2="6.5" y2="17.5"/><line x1="6.5" y1="6.5" x2="17.5" y2="17.5"/></g>`,
            13,
        );
    }

    private createQuoteIcon(): SVGSVGElement {
        return this.svgIcon(
            "0 0 24 24",
            `<g fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.2-1 4-3 5"/><path d="M20 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.2-1 4-3 5"/></g>`,
            12,
        );
    }

    private createChevronIcon(): SVGSVGElement {
        return this.svgIcon(
            "0 0 24 24",
            `<polyline fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="9 18 15 12 9 6"/>`,
            11,
        );
    }

    private positionPanel(): void {
        if (!this.root || !this.branch || this.root.hidden) return;
        const bounds = this.instances.view.contentEl.getBoundingClientRect();
        const panel = this.instances.view.contentEl.querySelector<HTMLElement>(".eg-relations-panel");
        this.hadRelationsPanel = !!panel;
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
        const maxAvailable = Math.max(160, Math.min(bounds.width - 24, blocker ? blocker.left - bounds.left - 24 : bounds.width - 24));
        if (!this.layoutManager.applyCustomSize(bounds, maxAvailable)) {
            const width = Math.min(344, bounds.width - 88, blocker ? blocker.left - bounds.left - 24 : 344);
            this.root.style.width = `${Math.max(160, width)}px`;
        }
        const appliedWidth = Number.parseFloat(this.root.style.width) || 344;
        const height = Math.min(this.root.offsetHeight, bounds.height - 24);
        let left = bounds.width - appliedWidth - 64;
        if (blocker) left = Math.min(left, blocker.left - bounds.left - appliedWidth - 12);
        this.root.style.left = `${Math.max(12, Math.min(bounds.width - appliedWidth - 12, left))}px`;
        this.root.style.top = `${Math.max(12, Math.min(bounds.height - height - 12, 52))}px`;
        this.layoutManager.restorePosition();
        if (this.activeViewMode() === "map" && Math.abs(appliedWidth - this.svgWidth) >= 20) {
            this.svgWidth = Math.max(260, Math.round(appliedWidth));
            this.rerenderSvgOnly();
        }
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
