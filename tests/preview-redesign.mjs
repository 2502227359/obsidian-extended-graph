import assert from 'node:assert/strict';
import { ExtendedGraphInstances } from '../src/pluginInstances.ts';
import { waitFor } from './graph-fixture.mjs';

async function openLocal(plugin, rootPath, anchorPath) {
    const leaf = plugin.app.workspace.getLeaf('tab');
    leaf.setPinned(true);
    await leaf.setViewState({ type: 'localgraph', state: { file: rootPath }, active: true });
    await waitFor(() => leaf.view.renderer?.nodes.some(node => node.id === anchorPath), '局部图谱应显示锚点');
    leaf.setPinned(false);
    const manager = ExtendedGraphInstances.graphsManager;
    manager.graphLeavesManager.initLeaf(leaf);
    manager.lifecycleManager.enablePlugin(leaf.view, undefined, false);
    await waitFor(() => manager.allInstances.get(leaf.id)?.graphEventsDispatcher.branches, '悬浮关联模块应就绪');
    return leaf;
}

async function hoverNode(leaf, path) {
    const toggle = leaf.view.contentEl.querySelector('.eg-hover-branches-toggle');
    if (toggle.getAttribute('aria-pressed') !== 'true') toggle.click();
    leaf.view.renderer.onNodeHover(new MouseEvent('mousemove', { clientX: 500, clientY: 340 }), path, '');
    await waitFor(() => {
        const panel = leaf.view.contentEl.querySelector('.eg-branch-preview');
        return panel && !panel.hidden && panel.dataset.anchor === path;
    }, '浮窗应显示目标节点');
    await waitFor(() => leaf.view.renderer.hanger.children.find(c => c.name === 'eg-branch-layer')?.alpha > 0.9, '临时层应完成淡入');
    return leaf.view.contentEl.querySelector('.eg-branch-preview');
}

export async function previewDualViewAndAutoList(plugin) {
    const { app } = plugin;
    const root = `preview-redesign-${Date.now()}`;
    const created = [];
    let smallLeaf, denseLeaf;
    try {
        await app.vault.createFolder(root);
        // 1. 常规样本（≤ 8 关联）
        const rootA = await app.vault.create(`${root}/RootA.md`, '[[AnchorA]]\n');
        const anchorA = await app.vault.create(`${root}/AnchorA.md`, '[[Out1]] [[Out2]]\n');
        const out1 = await app.vault.create(`${root}/Out1.md`, '[[NextHop]]\n');
        const out2 = await app.vault.create(`${root}/Out2.md`, '# Out2\n');
        const in1 = await app.vault.create(`${root}/In1.md`, '[[AnchorA]]\n');
        const nextHop = await app.vault.create(`${root}/NextHop.md`, '# Next\n');
        created.push(rootA, anchorA, out1, out2, in1, nextHop);

        // 2. 高连接样本（> 8 关联，应自动切列表）
        const rootB = await app.vault.create(`${root}/RootB.md`, '[[DenseAnchor]]\n');
        const denseTargets = [];
        for (let i = 1; i <= 10; ++i) {
            const f = await app.vault.create(`${root}/D${String(i).padStart(2, '0')}.md`, `# D${i}\n`);
            denseTargets.push(f);
            created.push(f);
        }
        const denseAnchor = await app.vault.create(
            `${root}/DenseAnchor.md`,
            denseTargets.map(f => `[[${f.path.slice(0, -3)}]]`).join(' '),
        );
        created.push(rootB, denseAnchor);

        await waitFor(() =>
            app.metadataCache.resolvedLinks[rootA.path]?.[anchorA.path]
            && app.metadataCache.resolvedLinks[anchorA.path]?.[out1.path]
            && app.metadataCache.resolvedLinks[in1.path]?.[anchorA.path]
            && denseTargets.every(f => app.metadataCache.resolvedLinks[denseAnchor.path]?.[f.path]),
            '重设计样本链接应完成索引',
        );

        // 验证常规节点默认小图、自适应包围盒无大片死白、标签外置不压圆圈、无中心重复文字
        smallLeaf = await openLocal(plugin, rootA.path, anchorA.path);
        const panel = await hoverNode(smallLeaf, anchorA.path);
        assert.equal(panel.dataset.viewMode, 'map', '≤ 8 个关联默认应显示关系小图');
        const svg = panel.querySelector('.eg-branch-preview-svg');
        const vbParts = svg.getAttribute('viewBox').split(/\s+/).map(Number);
        assert.ok(vbParts[3] < 210, `小图应按节点实际范围自适应裁切高度，不应保留固定大片空白：viewBox=${svg.getAttribute('viewBox')}`);
        const anchorGroup = panel.querySelector(`g.eg-branch-preview-node.is-anchor[data-path="${CSS.escape(anchorA.path)}"]`);
        assert.ok(anchorGroup, '小图应包含中心节点');
        assert.equal(anchorGroup.querySelector('text'), null, '中心节点不应再绘制重复遮挡文字');

        const neighborGroups = [...panel.querySelectorAll('g.eg-branch-preview-node:not(.is-anchor)')];
        assert.ok(neighborGroups.length >= 3, '小图应显示邻居节点');
        for (const group of neighborGroups) {
            const circle = group.querySelector('.eg-branch-preview-circle').getBoundingClientRect();
            const label = group.querySelector('.eg-branch-preview-label').getBoundingClientRect();
            const cx = circle.left + circle.width / 2;
            const cy = circle.top + circle.height / 2;
            const coversCenter = cx >= label.left && cx <= label.right && cy >= label.top && cy <= label.bottom;
            assert.equal(coversCenter, false, `小图节点标签不应覆盖圆心：${group.dataset.path}`);
        }

        // 手动切换至列表视图并验证联动高亮、不误触跳层、引用按钮与显式下钻
        panel.dispatchEvent(new PointerEvent('pointerenter'));
        smallLeaf.view.renderer.onNodeUnhover();
        panel.querySelector('.eg-branch-preview-view-btn[data-view="list"]').click();
        assert.equal(panel.dataset.viewMode, 'list', '点击列表图标应切换为结构化列表');
        const row = panel.querySelector(`.eg-branch-preview-row[data-path="${CSS.escape(out1.path)}"]`);
        assert.ok(row, '列表视图应展示邻居行');
        row.dispatchEvent(new PointerEvent('pointerenter', { bubbles: true }));
        assert.ok(row.classList.contains('is-highlighted'), '悬停列表行应高亮自身');
        const layer = smallLeaf.view.renderer.hanger.children.find(c => c.name === 'eg-branch-layer');
        const otherGhost = layer.children.find(c => c.name === `eg-branch-node:${out2.path}`);
        assert.ok(otherGhost.alpha < 0.5, '悬停列表行应同步压暗主图其他非高亮临时节点');
        await new Promise(resolve => setTimeout(resolve, 380));
        assert.equal(panel.dataset.anchor, anchorA.path, '列表视图悬停行不应自动跳入下一层');

        // 点击列表行引用按钮打开关联位置面板
        row.querySelector('[data-row-action="relations"]').click();
        await waitFor(() => smallLeaf.view.contentEl.querySelector('.eg-relations-panel'), '列表行引用按钮应打开关联面板');
        smallLeaf.view.contentEl.querySelector('.eg-relations-close').click();

        // 点击列表行深入按钮下钻到下一层并显示面包屑
        const currentRow = panel.querySelector(`.eg-branch-preview-row[data-path="${CSS.escape(out1.path)}"]`);
        currentRow.querySelector('[data-row-action="explore"]').click();
        await waitFor(() => panel.dataset.anchor === out1.path, '点击深入按钮应下钻到下一层');
        assert.ok(panel.querySelector(`.eg-branch-preview-trail-path[data-path="${CSS.escape(anchorA.path)}"]`), '下钻后应显示祖先面包屑');

        // 验证高倍放大下临时节点文字清晰度（resolution 跟随缩放）且大标签区域不拦截画布拖拽点击
        const branches = ExtendedGraphInstances.graphsManager.allInstances.get(smallLeaf.id).graphEventsDispatcher.branches;
        const renderer = smallLeaf.view.renderer;
        const origScale = renderer.scale;
        const origNodeScale = renderer.nodeScale;
        try {
            renderer.scale = 5.65;
            renderer.nodeScale = 0.42;
            branches.frame();
            const layerNow = renderer.hanger.children.find(c => c.name === 'eg-branch-layer');
            const ghostGroup = layerNow.children.find(c => c.name === `eg-branch-node:${out1.path}`);
            const ghostLabel = ghostGroup.children.find(c => c.text);
            assert.ok(ghostLabel.resolution >= 3, `高倍放大时临时节点文字 resolution 应动态提升防模糊：resolution=${ghostLabel.resolution}`);
            assert.equal(ghostLabel.eventMode, 'none', '临时节点文字不应拦截画布点击事件');
            const canvasRect = renderer.px.view.getBoundingClientRect();
            const farLabelHit = branches.preview.hitNode(new MouseEvent('pointerdown', {
                clientX: canvasRect.left + ghostGroup.getGlobalPosition().x + 90,
                clientY: canvasRect.top + ghostGroup.getGlobalPosition().y + 35,
            }));
            assert.equal(farLabelHit, undefined, '节点圆点外的空白／标签区域不应被 hitNode 误判命中而阻塞拖拽');
        } finally {
            renderer.scale = origScale;
            renderer.nodeScale = origNodeScale;
            branches.frame();
        }

        // 验证浮窗右下角手柄自由缩放时小图与字体同步等比放大，且双击复位
        panel.querySelector('.eg-branch-preview-view-btn[data-view="map"]').click();
        const handleSe = panel.querySelector('.eg-branch-preview-resize.is-se');
        assert.ok(handleSe, '浮窗应提供右下角缩放手柄');
        const beforeResize = panel.getBoundingClientRect();
        const beforeCircle = panel.querySelector('.eg-branch-preview-node.is-anchor .eg-branch-preview-circle').getBoundingClientRect();
        handleSe.dispatchEvent(new PointerEvent('pointerdown', {
            button: 0,
            pointerId: 21,
            clientX: beforeResize.right - 2,
            clientY: beforeResize.bottom - 2,
            bubbles: true,
        }));
        window.dispatchEvent(new PointerEvent('pointermove', {
            pointerId: 21,
            clientX: beforeResize.right + 160,
            clientY: beforeResize.bottom + 120,
            bubbles: true,
        }));
        window.dispatchEvent(new PointerEvent('pointerup', {
            pointerId: 21,
            clientX: beforeResize.right + 160,
            clientY: beforeResize.bottom + 120,
            bubbles: true,
        }));
        const afterResize = panel.getBoundingClientRect();
        const afterCircle = panel.querySelector('.eg-branch-preview-node.is-anchor .eg-branch-preview-circle').getBoundingClientRect();
        const scaleVar = Number.parseFloat(panel.style.getPropertyValue('--eg-preview-scale') || '1');
        assert.equal(panel.classList.contains('is-custom-size'), true, '缩放后浮窗应进入自定义尺寸态');
        assert.ok(afterResize.width >= beforeResize.width + 100, `拖动右下角应增大浮窗宽度：${beforeResize.width} -> ${afterResize.width}`);
        assert.ok(afterResize.height >= beforeResize.height + 80, `拖动右下角应增大浮窗高度：${beforeResize.height} -> ${afterResize.height}`);
        assert.ok(afterCircle.width > beforeCircle.width * 1.15, `放大浮窗后小图圆点应同步等比放大：${beforeCircle.width} -> ${afterCircle.width}`);
        assert.ok(scaleVar > 1.1, `放大浮窗后 UI 字体缩放变量应同步增大：--eg-preview-scale=${scaleVar}`);
        handleSe.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        assert.equal(panel.classList.contains('is-custom-size'), false, '双击缩放手柄应恢复自适应默认尺寸');
        assert.ok(Number.parseFloat(panel.style.getPropertyValue('--eg-preview-scale') || '1') <= 1.02, '双击复位后字体缩放应回到默认比例');

        // Escape 键应关闭浮窗
        panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        assert.equal(panel.hidden, true, '按 Esc 应收起浮窗');

        // 验证高连接节点（> 8 关联）自动切列表，且允许手动切小图
        denseLeaf = await openLocal(plugin, rootB.path, denseAnchor.path);
        const densePanel = await hoverNode(denseLeaf, denseAnchor.path);
        assert.equal(densePanel.dataset.viewMode, 'list', '> 8 个关联应自动默认切换为列表视图');
        assert.ok(densePanel.querySelectorAll('.eg-branch-preview-row').length >= 10, '列表应展示全部高连接关联');
        densePanel.querySelector('.eg-branch-preview-view-btn[data-view="map"]').click();
        assert.equal(densePanel.dataset.viewMode, 'map', '高连接节点仍支持手动切回关系小图');
        assert.ok(densePanel.querySelector('.eg-branch-preview-dense-tip'), '高连接小图应提示可切换列表');
    } finally {
        smallLeaf?.detach();
        denseLeaf?.detach();
        for (const file of created) {
            if (app.vault.getAbstractFileByPath(file.path)) await app.vault.delete(file);
        }
    }
}

export async function previewVisualStyleSetting(plugin) {
    const { app } = plugin;
    const settings = ExtendedGraphInstances.settings;
    const original = settings.hoverBranchVisualStyle;
    const root = `preview-style-${Date.now()}`;
    const created = [];
    let leaf;
    try {
        await app.vault.createFolder(root);
        const rootFile = await app.vault.create(`${root}/Root.md`, '[[Anchor]]\n');
        const anchor = await app.vault.create(`${root}/Anchor.md`, '[[Target]]\n');
        const target = await app.vault.create(`${root}/Target.md`, '# Target\n');
        created.push(rootFile, anchor, target);
        await waitFor(() =>
            app.metadataCache.resolvedLinks[rootFile.path]?.[anchor.path]
            && app.metadataCache.resolvedLinks[anchor.path]?.[target.path],
            '样式测试样本应完成索引',
        );

        assert.equal(settings.hoverBranchVisualStyle, 'tone', '悬浮关联区分方式应默认使用颜色深浅');
        leaf = await openLocal(plugin, rootFile.path, anchor.path);
        const panel = await hoverNode(leaf, anchor.path);
        assert.equal(panel.dataset.visualStyle, 'tone');

        settings.hoverBranchVisualStyle = 'dashed';
        ExtendedGraphInstances.graphsManager.allInstances.get(leaf.id).graphEventsDispatcher.branches.onCSSChange();
        assert.equal(panel.dataset.visualStyle, 'dashed', '切换为虚线样式后浮窗应即时更新');

        // 验证图谱节点跟随 Obsidian 字体开关（默认开启，并支持实时关闭恢复）
        const originalFontSetting = settings.useObsidianFont;
        const prevCssFont = document.body.style.getPropertyValue('--font-interface');
        try {
            assert.equal(settings.useObsidianFont, true, '图谱节点跟随 Obsidian 字体应默认开启');
            document.body.style.setProperty('--font-interface', '"LXGW WenKai Test", sans-serif');
            const instance = ExtendedGraphInstances.graphsManager.allInstances.get(leaf.id);
            for (const node of instance.nodesSet.extendedElementsMap.values()) node.extendedText.updateTextStyle();
            instance.graphEventsDispatcher.branches.onCSSChange();
            const coreNode = leaf.view.renderer.nodes.find(n => n.id === anchor.path);
            const coreStyle = coreNode.getTextStyle();
            const coreFont = Array.isArray(coreStyle.fontFamily) ? coreStyle.fontFamily.join(', ') : String(coreStyle.fontFamily);
            assert.ok(coreFont.includes('LXGW WenKai Test'), `主图节点应使用 Obsidian 界面字体：${coreFont}`);
            assert.ok((coreStyle.padding || 0) >= 6, `主图字体样式应保留至少 6px 内边距防止楷体笔画裁切：padding=${coreStyle.padding}`);

            // 模拟惰性创建 text（更新样式时 coreNode.text 尚不存在）与重建图形后仍应保持字体包装
            const extNode = instance.nodesSet.extendedElementsMap.get(anchor.path);
            const savedText = coreNode.text;
            coreNode.text = undefined;
            extNode.extendedText.restoreTextStyle?.();
            extNode.extendedText.updateTextStyle();
            coreNode.text = savedText;
            const lazyStyle = coreNode.getTextStyle();
            const lazyFont = Array.isArray(lazyStyle.fontFamily) ? lazyStyle.fontFamily.join(', ') : String(lazyStyle.fontFamily);
            assert.ok(lazyFont.includes('LXGW WenKai Test'), '惰性创建 text 的节点也必须完成字体包装');
            assert.ok((lazyStyle.padding || 0) >= 6, '惰性节点样式同样应包含防裁切内边距');

            // 模拟 setData 重建全部 GraphNode（例如保留分支或切深度）后，所有新节点均不得退回默认无衬线字体
            leaf.view.renderer.setData(leaf.view.engine.getData?.() ?? {
                nodes: Object.fromEntries(leaf.view.renderer.nodes.map(n => [n.id, { type: n.type, links: Object.fromEntries(Object.keys(n.forward || {}).map(k => [k, true])) }])),
                numLinks: leaf.view.renderer.links.length,
            });
            await waitFor(() => leaf.view.renderer.nodes.every(n => n.text), '重建后的节点文本应就绪');
            for (const rebuiltNode of leaf.view.renderer.nodes) {
                const ext = instance.nodesSet.extendedElementsMap.get(rebuiltNode.id);
                assert.equal(ext?.coreElement, rebuiltNode, `setData 重建后不得残留旧 coreElement 引用：${rebuiltNode.id}`);
                const rebuiltFont = String(rebuiltNode.text?.style?.fontFamily ?? '');
                assert.ok(rebuiltFont.includes('LXGW WenKai Test'), `setData 重建后节点实际文本字体必须仍为 Obsidian 字体：${rebuiltNode.id} -> ${rebuiltFont}`);
                assert.ok((rebuiltNode.text?.style?.padding || 0) >= 6, `setData 重建后节点文本应保留防裁切内边距：${rebuiltNode.id}`);
            }

            const layer = leaf.view.renderer.hanger.children.find(c => c.name === 'eg-branch-layer');
            const ghostLabel = layer.children.flatMap(g => g.children.filter(c => c.text))[0];
            assert.ok(String(ghostLabel.style.fontFamily).includes('LXGW WenKai Test'), '主图临时节点也应使用 Obsidian 界面字体');
            assert.ok((ghostLabel.style.padding || 0) >= 6, '主图临时节点也应包含防裁切内边距');

            settings.useObsidianFont = false;
            for (const node of instance.nodesSet.extendedElementsMap.values()) node.extendedText.updateTextStyle();
            instance.graphEventsDispatcher.branches.onCSSChange();
            const restoredStyle = coreNode.getTextStyle();
            const restoredFont = Array.isArray(restoredStyle.fontFamily) ? restoredStyle.fontFamily.join(', ') : String(restoredStyle.fontFamily);
            assert.equal(restoredFont.includes('LXGW WenKai Test'), false, '关闭字体跟随开关后应恢复默认字体');
        } finally {
            settings.useObsidianFont = originalFontSetting;
            if (prevCssFont) document.body.style.setProperty('--font-interface', prevCssFont);
            else document.body.style.removeProperty('--font-interface');
        }
    } finally {
        settings.hoverBranchVisualStyle = original;
        leaf?.detach();
        for (const file of created) {
            if (app.vault.getAbstractFileByPath(file.path)) await app.vault.delete(file);
        }
    }
}
