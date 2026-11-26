import { Component } from "obsidian";
import type { GraphInstances } from "../pluginInstances";
import type { PreviewCallbacks } from "../graph/previewLayer";

interface Point { x: number; y: number; }
interface Size { width: number; height?: number; }
interface WindowDrag { id: number; start: Point; origin: Point; }
export type ResizeEdge = "e" | "w" | "s" | "se" | "sw";

interface WindowResize {
    id: number;
    edge: ResizeEdge;
    start: Point;
    origin: { left: number; top: number; width: number; height: number };
}

const MIN_WIDTH = 260;
const MAX_WIDTH = 680;
const MIN_HEIGHT = 200;

/** 管理关联预览浮窗的拖动、自由缩放和当前视图位置／尺寸记忆。 */
export class PreviewLayout extends Component {
    dragging = false;
    resizing = false;
    private root?: HTMLElement;
    private position?: Point;
    private customSize?: Size;
    private drag?: WindowDrag;
    private resize?: WindowResize;

    constructor(
        private instances: GraphInstances,
        private callbacks: PreviewCallbacks,
        private onSizeChange?: () => void,
    ) {
        super();
    }

    override onload(): void {
        const win = this.instances.view.containerEl.win;
        this.registerDomEvent(win, "pointermove", event => this.move(event));
        this.registerDomEvent(win, "pointerup", event => this.endGesture(event.pointerId));
        this.registerDomEvent(win, "pointercancel", event => this.endGesture(event.pointerId));
        this.registerDomEvent(win, "blur", () => this.endGesture());
    }

    attach(root: HTMLElement): void {
        this.root = root;
        this.root.classList.add("is-floating");
    }

    get active(): boolean {
        return this.dragging || this.resizing;
    }

    get hasCustomSize(): boolean {
        return !!this.customSize;
    }

    startDrag(event: PointerEvent): void {
        if (event.button !== 0 || (event.target as Element).closest("button, a, [role='group'], .eg-branch-preview-resize")) return;
        const bounds = this.instances.view.contentEl.getBoundingClientRect(), panel = this.root!.getBoundingClientRect();
        event.preventDefault();
        this.drag = { id: event.pointerId, start: { x: event.clientX, y: event.clientY }, origin: { x: panel.left - bounds.left, y: panel.top - bounds.top } };
        this.dragging = true;
        this.root!.classList.add("is-dragging");
        this.callbacks.hold("mini");
    }

    startResize(event: PointerEvent, edge: ResizeEdge): void {
        if (event.button !== 0 || !this.root) return;
        const bounds = this.instances.view.contentEl.getBoundingClientRect();
        const panel = this.root.getBoundingClientRect();
        event.preventDefault();
        event.stopPropagation();
        this.resize = {
            id: event.pointerId,
            edge,
            start: { x: event.clientX, y: event.clientY },
            origin: {
                left: panel.left - bounds.left,
                top: panel.top - bounds.top,
                width: panel.width,
                height: panel.height,
            },
        };
        this.resizing = true;
        this.root.classList.add("is-resizing");
        this.callbacks.hold("mini");
    }

    resetSize(): void {
        this.customSize = undefined;
        if (!this.root) return;
        this.root.classList.remove("is-custom-size", "has-custom-height");
        this.root.style.removeProperty("height");
        this.onSizeChange?.();
    }

    applyCustomSize(bounds: DOMRect, maxAvailableWidth: number): boolean {
        if (!this.root || !this.customSize) return false;
        const width = Math.max(Math.min(MIN_WIDTH, maxAvailableWidth), Math.min(this.customSize.width, MAX_WIDTH, maxAvailableWidth));
        this.root.style.width = `${Math.round(width)}px`;
        this.root.classList.add("is-custom-size");
        if (this.customSize.height !== undefined) {
            const top = Number.parseFloat(this.root.style.top) || 52;
            const maxH = Math.max(MIN_HEIGHT, bounds.height - top - 12);
            const height = Math.max(MIN_HEIGHT, Math.min(this.customSize.height, maxH));
            this.root.style.height = `${Math.round(height)}px`;
            this.root.classList.add("has-custom-height");
        } else {
            this.root.style.removeProperty("height");
            this.root.classList.remove("has-custom-height");
        }
        return true;
    }

    private move(event: PointerEvent): void {
        if (this.drag && event.pointerId === this.drag.id) {
            const { origin, start } = this.drag;
            this.place({ x: origin.x + event.clientX - start.x, y: origin.y + event.clientY - start.y });
            return;
        }
        if (this.resize && event.pointerId === this.resize.id) {
            this.applyResize(event);
        }
    }

    private applyResize(event: PointerEvent): void {
        if (!this.root || !this.resize) return;
        const bounds = this.instances.view.contentEl.getBoundingClientRect();
        const { edge, start, origin } = this.resize;
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;

        let left = origin.left;
        let width = origin.width;
        let height = this.customSize?.height;

        const maxW = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, bounds.width - 24));
        if (edge.includes("e")) {
            width = Math.max(MIN_WIDTH, Math.min(maxW, origin.width + dx));
            if (left + width > bounds.width - 12) {
                left = Math.max(12, bounds.width - 12 - width);
            }
        }
        if (edge.includes("w")) {
            const right = origin.left + origin.width;
            width = Math.max(MIN_WIDTH, Math.min(maxW, right - 12, origin.width - dx));
            left = Math.max(12, right - width);
        }
        if (edge.includes("s")) {
            const maxH = Math.max(MIN_HEIGHT, bounds.height - origin.top - 12);
            height = Math.max(MIN_HEIGHT, Math.min(maxH, origin.height + dy));
        }

        const nextHeight = height ?? origin.height;
        if (this.collidesRelations(bounds, left, origin.top, width, nextHeight)) return;

        this.root.style.left = `${Math.round(left)}px`;
        this.root.style.width = `${Math.round(width)}px`;
        this.root.classList.add("is-custom-size");
        if (height !== undefined) {
            this.root.style.height = `${Math.round(height)}px`;
            this.root.classList.add("has-custom-height");
        } else {
            this.root.classList.remove("has-custom-height");
        }
        this.position = { x: left, y: origin.top };
        this.customSize = { width, height };
        this.onSizeChange?.();
    }

    private endGesture(id?: number): void {
        const hadDrag = !!this.drag && (id === undefined || id === this.drag.id);
        const hadResize = !!this.resize && (id === undefined || id === this.resize.id);
        if (!hadDrag && !hadResize) return;
        this.cancelDrag();
        if (!this.root?.matches(":hover") && !this.root?.contains(this.root.ownerDocument.activeElement)) {
            this.callbacks.leave("mini");
        }
    }

    restorePosition(): boolean {
        return !!this.position && this.place(this.position);
    }

    cancelDrag(): void {
        this.drag = undefined;
        this.resize = undefined;
        this.dragging = false;
        this.resizing = false;
        this.root?.classList.remove("is-dragging", "is-resizing");
    }

    private place(point: Point): boolean {
        if (!this.root) return false;
        const bounds = this.instances.view.contentEl.getBoundingClientRect();
        const x = Math.max(12, Math.min(point.x, bounds.width - this.root.offsetWidth - 12));
        const y = Math.max(52, Math.min(point.y, bounds.height - this.root.offsetHeight - 12));
        if (this.collidesRelations(bounds, x, y, this.root.offsetWidth, this.root.offsetHeight)) return false;
        this.root.style.left = `${x}px`;
        this.root.style.top = `${y}px`;
        this.position = { x, y };
        return true;
    }

    private collidesRelations(bounds: DOMRect, x: number, y: number, w: number, h: number): boolean {
        const blocker = this.instances.view.contentEl.querySelector<HTMLElement>(".eg-relations-panel")?.getBoundingClientRect();
        if (!blocker) return false;
        return bounds.left + x < blocker.right
            && bounds.left + x + w > blocker.left
            && bounds.top + y < blocker.bottom
            && bounds.top + y + h > blocker.top;
    }

    override onunload(): void {
        this.cancelDrag();
    }
}
