import { Container, Graphics, Text } from "pixi.js";
import type { NeighborBranch, BranchEdge } from "../relations/neighbors";
import { ExtendedGraphInstances, type GraphInstances } from "../pluginInstances";
import type { HoverBranchVisualStyle } from "../settings/settings";
import * as Color from "../colors/color-bits";
import { nodeLabel } from "../ui/nodeLabels";

export type PreviewRegion = "main" | "mini";

export interface PreviewCallbacks {
    enter(path: string, event: MouseEvent, region?: PreviewRegion): void;
    leave(region?: PreviewRegion): void;
    hold(region: PreviewRegion): void;
    highlight(path?: string): void;
    explore(path: string): void;
    close(): void;
    retain(): void;
    relations(source: string, target: string): void;
    open(path: string, event: MouseEvent): void;
    page(delta: number): void;
    toggleSources(): void;
}

interface Point {
    x: number;
    y: number;
}

interface PreviewNode {
    path: string;
    group: Container;
    shape?: Graphics;
    label?: Text;
    ring?: Graphics;
    core: boolean;
}

interface PreviewEdge {
    edge: BranchEdge;
    graphic: Graphics;
    trail: boolean;
}

interface PreviewColors {
    accent: number;
    accentText: number;
    surface: number;
    text: number;
}

/** 主图中的临时分支绘制层，不参与核心节点、边和力学数据。 */
export class PreviewLayer {
    private root?: Container;
    private nodes = new Map<string, PreviewNode>();
    private edges: PreviewEdge[] = [];
    private offsets = new Map<string, Point>();
    private anchor = "";
    private visiblePaths: string[] = [];
    private visibleEdges: BranchEdge[] = [];
    private trailEdgeKeys = new Set<string>();
    private edgeKeys = new Set<string>();
    private alpha = 0;
    private anchorOrigin: Point = { x: 0, y: 0 };
    private colors: PreviewColors;
    private highlightedPath?: string;

    constructor(private readonly instances: GraphInstances, private readonly callbacks: PreviewCallbacks) { }

    show(branch: NeighborBranch, trail: string[], trailEdges: BranchEdge[]): void {
        this.refreshColors();
        const previous = new Map([...this.nodes].map(([path, node]) => [path, { x: node.group.x, y: node.group.y }]));
        const origin = this.corePosition(branch.anchor) ?? previous.get(branch.anchor) ?? { x: 0, y: 0 };
        this.clear();
        this.ensureRoot();
        this.anchor = branch.anchor;
        this.anchorOrigin = origin;
        this.visiblePaths = this.uniquePaths([branch.anchor, ...trail, ...branch.nodes]);
        this.visibleEdges = this.uniqueEdges([...trailEdges, ...branch.edges]);
        this.trailEdgeKeys = new Set(trailEdges.map(edge => this.edgeKey(edge.source, edge.target)));
        this.edgeKeys = new Set(this.visibleEdges.map(edge => this.edgeKey(edge.source, edge.target)));
        this.buildNodes(previous);
        this.buildEdges();
        this.updatePositions();
        this.alpha = 0;
        if (this.root) this.root.alpha = this.alpha;
    }

    onCSSChange(): void {
        this.refreshColors();
        if (!this.root) return;
        for (const node of this.nodes.values()) this.refreshNodeVisuals(node);
        for (const edge of this.edges) this.drawEdge(edge);
        this.instances.renderer.changed();
    }

    setHighlight(path?: string): void {
        if (this.highlightedPath === path) return;
        this.highlightedPath = path;
        if (!this.root) return;
        for (const node of this.nodes.values()) this.refreshNodeVisuals(node);
        for (const edge of this.edges) this.drawEdge(edge);
        this.instances.renderer.changed();
    }

    frame(alpha: number): void {
        if (!this.root) return;
        this.alpha = Math.max(0, Math.min(1, alpha));
        this.root.alpha = this.alpha;
        this.updatePositions();
    }

    clear(): void {
        this.nodes.clear();
        this.edges = [];
        this.offsets.clear();
        this.visiblePaths = [];
        this.visibleEdges = [];
        this.trailEdgeKeys.clear();
        this.edgeKeys.clear();
        this.highlightedPath = undefined;
        this.alpha = 0;
        if (this.root) {
            this.root.removeFromParent();
            this.root.destroy({ children: true });
            this.root = undefined;
        }
    }

    private ensureRoot(): void {
        if (this.root) return;
        this.root = new Container();
        this.root.name = "eg-branch-layer";
        this.root.eventMode = "passive";
        this.instances.renderer.hanger.addChild(this.root);
    }

    private buildNodes(previous: Map<string, Point>): void {
        if (!this.root) return;
        const missing = this.visiblePaths.filter(path => !this.corePosition(path) && path !== this.anchor && !previous.has(path));
        const baseAngle = this.outwardAngle();
        let missingIndex = 0;
        for (const path of this.visiblePaths) {
            const core = !!this.corePosition(path);
            const group = new Container();
            group.name = `eg-branch-node:${path}`;
            const previewNode: PreviewNode = { path, group, core };
            if (core) {
                previewNode.ring = this.createRing();
                group.addChild(previewNode.ring);
            }
            else {
                this.offsets.set(path, this.nodeOffset(path, previous, missingIndex, missing.length, baseAngle));
                if (missing.includes(path)) ++missingIndex;
                this.buildGhost(previewNode);
            }
            this.nodes.set(path, previewNode);
            this.root.addChild(group);
        }
    }

    private buildGhost(node: PreviewNode): void {
        const { group, path } = node;
        const shape = new Graphics();
        node.shape = shape;
        this.drawGhost(shape, path);
        shape.eventMode = "static";
        shape.cursor = "pointer";
        node.label = this.createLabel(path);
        group.addChild(shape);
        node.label.eventMode = "static";
        node.label.cursor = "pointer";
        group.addChild(node.label);
        this.bindNodeEvents(node.label, path);
        this.bindNodeEvents(shape, path);
    }

    private nodeOffset(path: string, previous: Map<string, Point>, index: number, total: number, baseAngle: number): Point {
        if (path === this.anchor) return { x: 0, y: 0 };
        const point = previous.get(path);
        return point ? { x: point.x - this.anchorOrigin.x, y: point.y - this.anchorOrigin.y } : this.outwardOffset(index, total, baseAngle);
    }

    private outwardAngle(): number {
        const coreNodes = this.instances.renderer.nodes.filter(node => node.id !== this.anchor && Number.isFinite(node.x) && Number.isFinite(node.y));
        if (!coreNodes.length) return -Math.PI / 2;
        let sumX = 0, sumY = 0;
        for (const node of coreNodes) {
            sumX += node.x;
            sumY += node.y;
        }
        const cx = sumX / coreNodes.length, cy = sumY / coreNodes.length;
        const dx = this.anchorOrigin.x - cx, dy = this.anchorOrigin.y - cy;
        return Math.hypot(dx, dy) > 8 ? Math.atan2(dy, dx) : -Math.PI / 2;
    }

    private outwardOffset(index: number, total: number, baseAngle: number): Point {
        const baseRadius = Math.max(88, 60 + Math.min(total, 10) * 7);
        if (total <= 1) return { x: Math.cos(baseAngle) * baseRadius, y: Math.sin(baseAngle) * baseRadius };
        const spread = total > 8 ? Math.PI * 1.45 : Math.min(Math.PI * 1.12, 0.65 + total * 0.23);
        const ratio = index / (total - 1) - 0.5;
        const angle = baseAngle + ratio * spread;
        const radius = total > 6 && index % 2 === 1 ? baseRadius + 40 : baseRadius;
        return { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius };
    }

    private buildEdges(): void {
        if (!this.root) return;
        for (const edge of this.visibleEdges) {
            if (!this.nodes.has(edge.source) || !this.nodes.has(edge.target)) continue;
            const graphic = new Graphics();
            graphic.name = `eg-branch-edge:${edge.source}->${edge.target}`;
            graphic.eventMode = "static";
            graphic.cursor = "context-menu";
            this.bindEdgeEvents(graphic);
            this.edges.push({ edge, graphic, trail: this.trailEdgeKeys.has(this.edgeKey(edge.source, edge.target)) });
            this.root.addChildAt(graphic, 0);
        }
    }

    private updatePositions(): void {
        if (!this.root) return;
        const anchorPoint = this.corePosition(this.anchor) ?? this.anchorOrigin;
        for (const [path, node] of this.nodes) {
            const position = node.core ? this.corePosition(path) : this.add(anchorPoint, this.offsets.get(path));
            if (!position) continue;
            node.group.position.set(position.x, position.y);
            if (node.ring) this.drawRing(node.ring, path, this.coreRadius(path));
        }
        for (const edge of this.edges) this.drawEdge(edge);
    }

    private drawEdge(item: PreviewEdge): void {
        const rawSource = this.positionOf(item.edge.source);
        const rawTarget = this.positionOf(item.edge.target);
        if (!rawSource || !rawTarget) return;
        const dx = rawTarget.x - rawSource.x, dy = rawTarget.y - rawSource.y;
        const dist = Math.hypot(dx, dy);
        item.graphic.clear();
        if (dist < 2) return;

        const ux = dx / dist, uy = dy / dist;
        const hasReverse = this.edgeKeys.has(this.edgeKey(item.edge.target, item.edge.source));
        const shift = hasReverse ? 2.5 : 0;
        const nx = -uy * shift, ny = ux * shift;

        const startPad = this.nodeVisualRadius(item.edge.source) + 2;
        const endPad = this.nodeVisualRadius(item.edge.target) + 3;
        if (dist <= startPad + endPad + 4) return;

        const start: Point = { x: rawSource.x + ux * startPad + nx, y: rawSource.y + uy * startPad + ny };
        const end: Point = { x: rawTarget.x - ux * endPad + nx, y: rawTarget.y - uy * endPad + ny };

        const style = this.visualStyle();
        const isOutgoing = item.edge.source === this.anchor;
        const isIncoming = item.edge.target === this.anchor;
        const isGhostEdge = !this.nodes.get(item.edge.source)?.core || !this.nodes.get(item.edge.target)?.core;
        const highlighted = !!this.highlightedPath && (item.edge.source === this.highlightedPath || item.edge.target === this.highlightedPath);
        const dimmed = !!this.highlightedPath && !highlighted;

        let width = 1.6;
        let alpha = 0.72;
        if (highlighted) {
            width = 2.4;
            alpha = 0.95;
        } else if (dimmed) {
            width = 1.3;
            alpha = 0.16;
        } else if (item.trail) {
            width = 2.0;
            alpha = 0.88;
        } else if (style === "tone") {
            if (isOutgoing) { width = 1.8; alpha = 0.80; }
            else if (isIncoming) { width = 1.4; alpha = 0.42; }
            else { width = 1.4; alpha = 0.48; }
        } else {
            width = isOutgoing ? 1.7 : 1.5;
            alpha = isOutgoing ? 0.78 : 0.65;
        }

        const useDashed = style === "dashed" && !item.trail && (isIncoming || isGhostEdge);
        const lineEnd: Point = { x: end.x - ux * 5, y: end.y - uy * 5 };
        item.graphic.lineStyle({ width, color: this.colors.accentText, alpha });
        if (useDashed) this.drawDashedSegment(item.graphic, start, lineEnd, 5, 4);
        else {
            item.graphic.moveTo(start.x, start.y);
            item.graphic.lineTo(lineEnd.x, lineEnd.y);
        }
        this.drawArrow(item.graphic, start, end, alpha);
    }

    private drawDashedSegment(graphic: Graphics, start: Point, end: Point, dash: number, gap: number): void {
        const dx = end.x - start.x, dy = end.y - start.y;
        const length = Math.hypot(dx, dy);
        if (!length) return;
        const ux = dx / length, uy = dy / length;
        let traveled = 0;
        while (traveled < length) {
            const segEnd = Math.min(length, traveled + dash);
            graphic.moveTo(start.x + ux * traveled, start.y + uy * traveled);
            graphic.lineTo(start.x + ux * segEnd, start.y + uy * segEnd);
            traveled = segEnd + gap;
        }
    }

    private drawArrow(graphic: Graphics, source: Point, target: Point, alpha: number): void {
        const angle = Math.atan2(target.y - source.y, target.x - source.x);
        const wing = 7.5;
        const spread = 0.48;
        const left: Point = { x: target.x - Math.cos(angle - spread) * wing, y: target.y - Math.sin(angle - spread) * wing };
        const right: Point = { x: target.x - Math.cos(angle + spread) * wing, y: target.y - Math.sin(angle + spread) * wing };
        graphic.lineStyle(0);
        graphic.beginFill(this.colors.accentText, alpha);
        graphic.moveTo(target.x, target.y);
        graphic.lineTo(left.x, left.y);
        graphic.lineTo(right.x, right.y);
        graphic.closePath();
        graphic.endFill();
    }

    private nodeVisualRadius(path: string): number {
        const node = this.nodes.get(path);
        if (!node) return 12;
        return node.core ? this.coreRadius(path) : (this.highlightedPath === path ? 12.5 : 11);
    }

    private positionOf(path: string): Point | undefined {
        const node = this.nodes.get(path);
        if (!node) return;
        return node.core ? this.corePosition(path) : this.add(this.corePosition(this.anchor) ?? this.anchorOrigin, this.offsets.get(path));
    }

    hitNode(event: MouseEvent): { path: string; edge?: BranchEdge } | undefined {
        if (!this.root || this.alpha < 0.05) return;
        const { x, y } = this.pointerPosition(event);
        for (const [path, node] of this.nodes) {
            if (!node.core && node.group.getBounds().contains(x, y)) return { path, edge: this.relationEdge(path) };
        }
    }

    hitCoreNode(event: MouseEvent): boolean {
        const { x, y } = this.pointerPosition(event);
        return this.instances.renderer.nodes.some(node =>
            node.circle?.containsPoint({ x, y })
            || (node.text?.eventMode === "static" && node.text.containsPoint({ x, y })));
    }

    moveNode(path: string, from: MouseEvent, to: MouseEvent): void {
        const node = this.nodes.get(path);
        if (!this.root || !node || node.core) return;
        const start = this.root.toLocal(this.pointerPosition(from));
        const end = this.root.toLocal(this.pointerPosition(to));
        const anchor = this.corePosition(this.anchor) ?? this.anchorOrigin;
        this.offsets.set(path, { x: node.group.x + end.x - start.x - anchor.x, y: node.group.y + end.y - start.y - anchor.y });
        this.updatePositions();
    }

    hitEdge(event: MouseEvent): BranchEdge | undefined {
        if (!this.root || this.alpha < 0.05) return;
        const point = this.pointerPosition(event);
        for (const { edge } of this.edges) {
            const source = this.nodes.get(edge.source)?.group.getGlobalPosition();
            const target = this.nodes.get(edge.target)?.group.getGlobalPosition();
            if (!source || !target) continue;
            const dx = target.x - source.x, dy = target.y - source.y;
            const length = dx * dx + dy * dy;
            if (!length) continue;
            const t = Math.max(0, Math.min(1, ((point.x - source.x) * dx + (point.y - source.y) * dy) / length));
            if (Math.hypot(point.x - source.x - t * dx, point.y - source.y - t * dy) <= 7) return edge;
        }
    }

    private pointerPosition(event: MouseEvent): Point {
        const bounds = this.instances.renderer.interactiveEl.getBoundingClientRect();
        const screen = this.instances.renderer.px.renderer.screen;
        return { x: (event.clientX - bounds.left) * screen.width / bounds.width, y: (event.clientY - bounds.top) * screen.height / bounds.height };
    }

    private corePosition(path: string): Point | undefined {
        const node = this.instances.renderer.nodes.find(item => item.id === path);
        if (!node) return;
        return { x: node.x, y: node.y };
    }

    private coreRadius(path: string): number {
        const node = this.instances.renderer.nodes.find(item => item.id === path);
        if (!node) return 15;
        return Math.max(14, Math.min(96, node.getSize() + 6));
    }

    private createRing(): Graphics {
        const ring = new Graphics();
        ring.eventMode = "none";
        return ring;
    }

    private drawRing(ring: Graphics, path: string, radius: number): void {
        ring.clear();
        const isAnchor = path === this.anchor;
        const highlighted = this.highlightedPath === path;
        const dimmed = !!this.highlightedPath && !highlighted && !isAnchor;
        const incomingOnly = this.isIncomingOnly(path);
        const style = this.visualStyle();

        if (isAnchor || highlighted) {
            ring.beginFill(this.colors.accent, isAnchor ? 0.14 : 0.18);
            ring.drawCircle(0, 0, radius + 4.5);
            ring.endFill();
        }

        const ringAlpha = dimmed ? 0.25 : (isAnchor || highlighted ? 0.95 : (style === "tone" && incomingOnly ? 0.50 : 0.80));
        const ringWidth = isAnchor ? 2.2 : (highlighted ? 2.5 : 1.8);
        ring.lineStyle({ width: ringWidth, color: this.colors.accentText, alpha: ringAlpha });
        ring.drawCircle(0, 0, radius);
    }

    private createLabel(path: string): Text {
        const label = new Text(nodeLabel(path, this.visiblePaths, 14), { fontSize: 12, fill: this.colors.text });
        label.anchor.set(0.5, 0);
        label.position.set(0, 19);
        label.eventMode = "none";
        return label;
    }

    private bindNodeEvents(shape: Graphics | Text, path: string): void {
        shape.on("pointerover", event => {
            this.callbacks.hold("main");
            this.callbacks.highlight(path);
            this.callbacks.enter(path, this.mouseEvent(event), "main");
        });
        shape.on("pointerout", () => {
            this.callbacks.highlight(undefined);
            this.callbacks.leave("main");
        });
    }

    private bindEdgeEvents(graphic: Graphics): void {
        graphic.on("pointerover", () => {
            this.callbacks.hold("main");
        });
        graphic.on("pointerout", () => this.callbacks.leave("main"));
    }

    private relationEdge(path: string): BranchEdge | undefined {
        return this.visibleEdges.find(edge => edge.source === this.anchor && edge.target === path)
            ?? this.visibleEdges.find(edge => edge.target === this.anchor && edge.source === path)
            ?? this.visibleEdges.find(edge => edge.source === path || edge.target === path);
    }

    private isIncomingOnly(path: string): boolean {
        if (path === this.anchor) return false;
        const outgoing = this.edgeKeys.has(this.edgeKey(this.anchor, path));
        const incoming = this.edgeKeys.has(this.edgeKey(path, this.anchor));
        return incoming && !outgoing;
    }

    private add(left: Point, right?: Point): Point {
        return { x: left.x + (right?.x ?? 0), y: left.y + (right?.y ?? 0) };
    }

    private uniquePaths(paths: string[]): string[] {
        return [...new Set(paths.filter(Boolean))];
    }

    private edgeKey(source: string, target: string): string {
        return `${source}\u0000${target}`;
    }

    private uniqueEdges(edges: BranchEdge[]): BranchEdge[] {
        const seen = new Set<string>();
        return edges.filter(edge => {
            const key = this.edgeKey(edge.source, edge.target);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    }

    private drawGhost(shape: Graphics, path: string): void {
        shape.clear();
        const highlighted = this.highlightedPath === path;
        const incomingOnly = this.isIncomingOnly(path);
        const style = this.visualStyle();

        // 保留充足点击/拖动热区
        shape.beginFill(0xffffff, 0.001);
        shape.drawCircle(0, 0, 16);
        shape.endFill();

        const outerR = highlighted ? 12.5 : 11;
        const innerR = highlighted ? 6.5 : 5.5;

        if (highlighted) {
            shape.beginFill(this.colors.accent, 0.18);
            shape.drawCircle(0, 0, 16.5);
            shape.endFill();
        }

        if (style === "dashed") {
            shape.beginFill(this.colors.surface, 0.92);
            shape.drawCircle(0, 0, outerR);
            shape.endFill();
            shape.beginFill(this.colors.accent, highlighted ? 0.20 : 0.12);
            shape.drawCircle(0, 0, outerR);
            shape.endFill();
            this.drawDashedCircle(shape, outerR, highlighted ? 1.8 : 1.4, highlighted ? 0.95 : 0.76);
            shape.lineStyle(0);
            shape.beginFill(this.colors.accent, highlighted ? 0.98 : 0.85);
            shape.drawCircle(0, 0, innerR);
            shape.endFill();
        } else {
            // 颜色深浅区分：外圈柔和着色环 + 内核主色点（引出更深、引入更柔和）
            const ringAlpha = highlighted ? 0.90 : (incomingOnly ? 0.40 : 0.65);
            const fillAlpha = highlighted ? 0.24 : (incomingOnly ? 0.10 : 0.17);
            const coreAlpha = highlighted ? 0.98 : (incomingOnly ? 0.60 : 0.88);
            shape.beginFill(this.colors.surface, 0.94);
            shape.drawCircle(0, 0, outerR);
            shape.endFill();
            shape.lineStyle({ width: highlighted ? 1.8 : 1.4, color: this.colors.accent, alpha: ringAlpha });
            shape.beginFill(this.colors.accent, fillAlpha);
            shape.drawCircle(0, 0, outerR);
            shape.endFill();
            shape.lineStyle(0);
            shape.beginFill(this.colors.accent, coreAlpha);
            shape.drawCircle(0, 0, innerR);
            shape.endFill();
        }
    }

    private drawDashedCircle(shape: Graphics, radius: number, width: number, alpha: number): void {
        const segments = 12;
        const step = (Math.PI * 2) / segments;
        const dashArc = step * 0.58;
        shape.lineStyle({ width, color: this.colors.accent, alpha });
        for (let i = 0; i < segments; ++i) {
            const start = i * step;
            shape.moveTo(Math.cos(start) * radius, Math.sin(start) * radius);
            shape.arc(0, 0, radius, start, start + dashArc);
        }
    }

    private refreshNodeVisuals(node: PreviewNode): void {
        const isAnchor = node.path === this.anchor;
        const highlighted = this.highlightedPath === node.path;
        const dimmed = !!this.highlightedPath && !highlighted && !isAnchor;
        node.group.alpha = dimmed ? 0.34 : 1;
        if (node.shape) this.drawGhost(node.shape, node.path);
        if (node.label) node.label.style.fill = this.colors.text;
        if (node.ring) this.drawRing(node.ring, node.path, this.coreRadius(node.path));
    }

    private visualStyle(): HoverBranchVisualStyle {
        return ExtendedGraphInstances.settings.hoverBranchVisualStyle === "dashed" ? "dashed" : "tone";
    }

    private refreshColors(): void {
        const style = this.instances.view.containerEl.win.getComputedStyle(this.instances.renderer.interactiveEl);
        const color = (variable: string) => Color.parseCSS(style.getPropertyValue(variable).trim()).rgb;
        this.colors = {
            accent: color("--interactive-accent"),
            accentText: color("--text-accent"),
            surface: color("--background-primary"),
            text: color("--text-normal"),
        };
    }

    private mouseEvent(event: unknown): MouseEvent {
        const nativeEvent = (event as { nativeEvent?: unknown }).nativeEvent;
        return (nativeEvent ?? event) as MouseEvent;
    }
}
