import { useEffect, useState } from 'react';
import { ClipboardPaste, Plus, Sparkles, Trash2, X } from 'lucide-react';
import type { GradingItemDetail } from '../../../shared/types';
import { blobToDataUrl } from '../../../shared/ai-engine';
import { parsePoints, points } from '../../../shared/score-policy';
import { appendUniqueDataUrls, filesToAppendedDataUrls, pickImageFilesFromDataTransfer } from '../../components/ui/clipboardImages';
import { Button, Dropzone, Input, Modal, Textarea } from '../../components/ui/primitives';

interface CriterionDraft {
  unitLabel: string;
  description: string;
  maxScore: string;
  stepScore: string;
}

const DEFAULT_CRITERIA: CriterionDraft[] = [
  { unitLabel: '第 1 问', description: '正确列出公式或思路', maxScore: '4', stepScore: '1' },
  { unitLabel: '第 1 问', description: '代入计算与单位正确', maxScore: '6', stepScore: '1' },
];

export function GradingItemModal({
  open,
  onOpenChange,
  examId,
  editingItem,
  nextItemNumber,
  onSaved,
  onNotify,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  examId: string;
  editingItem: GradingItemDetail | null;
  nextItemNumber: number;
  onSaved: (savedItemId: string) => Promise<void>;
  onNotify: (msg: string, tone?: 'ok' | 'err') => void;
}) {
  const [iLabel, setILabel] = useState('15');
  const [iPrompt, setIPrompt] = useState('');
  const [iRefAns, setIRefAns] = useState('');
  const [iRefImgs, setIRefImgs] = useState<string[]>([]);
  const [iCriteria, setICriteria] = useState<CriterionDraft[]>(DEFAULT_CRITERIA);
  const [criteriaTouched, setCriteriaTouched] = useState(false);
  const [aiBreaking, setAiBreaking] = useState(false);

  useEffect(() => {
    if (!open) return;
    setCriteriaTouched(false);
    setILabel(editingItem?.label || String(nextItemNumber));
    setIPrompt(editingItem?.prompt || '');
    setIRefAns(editingItem?.rubric?.referenceAnswer || '');
    setIRefImgs([]);
    if (editingItem?.rubric) {
      const unitMap = new Map(editingItem.scoringUnits.map((u) => [u.id, u.label]));
      setICriteria(
        editingItem.rubric.criteria.map((c) => ({
          unitLabel: unitMap.get(c.scoringUnitId) || '第 1 问',
          description: c.description,
          maxScore: points(c.maxUnits),
          stepScore: points(c.stepUnits),
        })),
      );
    } else {
      setICriteria(DEFAULT_CRITERIA.map((c) => ({ ...c })));
    }
  }, [open, editingItem, nextItemNumber]);

  async function runAiBreakdown(imagesOverride?: string[]) {
    const useImgs = imagesOverride ?? iRefImgs;
    setAiBreaking(true);
    try {
      const totalHint = iCriteria.reduce((s, c) => s + (Number(c.maxScore) || 0), 0);
      const res = await window.workbenchApi.ai.breakdownReference({
        prompt: iPrompt,
        referenceAnswer: iRefAns,
        referenceImageDataUrls: useImgs,
        totalScoreHint: (editingItem || criteriaTouched) && totalHint > 0 ? String(totalHint) : undefined,
      });
      if (res.referenceAnswer) setIRefAns(res.referenceAnswer);
      setICriteria(
        res.criteria.map((c) => ({
          unitLabel: c.unitLabel,
          description: c.description,
          maxScore: c.maxScore,
          stepScore: c.stepScore,
        })),
      );
      onNotify(
        `AI 已${useImgs.length ? '识图并' : ''}自动拆解出 ${res.criteria.length} 条评分点，请核对后保存`,
      );
    } catch (e) {
      onNotify((e as Error).message, 'err');
    } finally {
      setAiBreaking(false);
    }
  }

  async function handlePasteImages(e: React.ClipboardEvent) {
    const imgFiles = pickImageFilesFromDataTransfer(e.clipboardData, 4);
    if (imgFiles.length > 0) {
      e.preventDefault();
      const next = await filesToAppendedDataUrls(iRefImgs, imgFiles, 4);
      setIRefImgs(next);
      await runAiBreakdown(next);
      return;
    }
    const plain = e.clipboardData?.getData('text/plain') || '';
    if (!plain.trim()) {
      try {
        const shot = await window.workbenchApi.readClipboardImage();
        if (shot) {
          e.preventDefault();
          const next = appendUniqueDataUrls(iRefImgs, [shot.dataUrl], 4);
          setIRefImgs(next);
          await runAiBreakdown(next);
        }
      } catch {
        // ignore
      }
    }
  }

  async function handlePasteClipboardImageBtn() {
    try {
      const shot = await window.workbenchApi.readClipboardImage();
      if (!shot) {
        onNotify('剪贴板中暂无图片，请先截图或复制答案图片后重试', 'err');
        return;
      }
      const next = appendUniqueDataUrls(iRefImgs, [shot.dataUrl], 4);
      setIRefImgs(next);
      await runAiBreakdown(next);
    } catch (e) {
      onNotify((e as Error).message || '读取剪贴板图片失败', 'err');
    }
  }

  async function saveItem() {
    try {
      const unitNames = [...new Set(iCriteria.map((c) => c.unitLabel.trim() || '第 1 问'))];
      const scoringUnits = unitNames.map((label) => ({
        label,
        maxUnits: iCriteria
          .filter((c) => (c.unitLabel.trim() || '第 1 问') === label)
          .reduce((s, c) => s + parsePoints(c.maxScore || '0'), 0),
      }));
      const criteria = iCriteria.map((c) => ({
        scoringUnitIndex: Math.max(0, unitNames.indexOf(c.unitLabel.trim() || '第 1 问')),
        description: c.description,
        maxUnits: parsePoints(c.maxScore || '0'),
        stepUnits: Math.max(50, parsePoints(c.stepScore || '1')),
        exclusiveGroup: null,
      }));
      const saved = await window.workbenchApi.grading.saveItem({
        examId,
        itemId: editingItem?.id,
        label: iLabel,
        prompt: iPrompt,
        referenceAnswer: iRefAns,
        scoringUnits,
        criteria,
      });
      onOpenChange(false);
      await onSaved(saved.id);
      onNotify(`已保存「第 ${saved.label} 题」并在本场成绩表中自动关联了对应成绩列`);
    } catch (e) {
      onNotify((e as Error).message, 'err');
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={editingItem ? `编辑第 ${editingItem.label} 题细则` : '新建主观题与评分细则'}
      subtitle="支持粘贴参考答案文字或上传参考答案照片，由 AI 一键拆解出得分点清单"
      size="lg"
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>取消</Button>
          <Button variant="primary" onClick={() => void saveItem()}>
            保存题目与细则
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3.5" onPaste={(e) => void handlePasteImages(e)}>
        <div className="grid grid-cols-4 gap-3">
          <label className="flex flex-col gap-1 text-xs font-medium">
            题号 *
            <Input value={iLabel} onChange={(e) => setILabel(e.target.value)} placeholder="如 15" />
          </label>
          <label className="col-span-3 flex flex-col gap-1 text-xs font-medium">
            题干摘要（可选）
            <Input value={iPrompt} onChange={(e) => setIPrompt(e.target.value)} placeholder="简述本题情景与设问" />
          </label>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-xs font-medium">参考答案（支持文字或直接 ⌘V/Ctrl+V 粘贴答案截图自动识图拆点）</span>
            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                variant="ghost"
                disabled={aiBreaking}
                onClick={() => void handlePasteClipboardImageBtn()}
              >
                <ClipboardPaste className="w-3.5 h-3.5" /> 粘贴剪贴板图片
              </Button>
              <Button size="xs" variant="soft" disabled={aiBreaking} onClick={() => void runAiBreakdown()}>
                <Sparkles className="w-3.5 h-3.5" /> {aiBreaking ? 'AI 拆解中…' : 'AI 一键拆解得分点'}
              </Button>
            </div>
          </div>
          <Textarea
            rows={3}
            value={iRefAns}
            onChange={(e) => setIRefAns(e.target.value)}
            placeholder="粘贴参考答案公式与给分步骤，或直接粘贴/拖拽参考答案截图自动识别…"
          />
          <Dropzone
            accept="image/png,image/jpeg,image/webp"
            title="上传/拖入参考答案照片（支持自动识图并拆出得分点）"
            fileName={iRefImgs.length ? `已添加 ${iRefImgs.length} 张参考图` : undefined}
            onFiles={async (files) => {
              const urls = await Promise.all(files.slice(0, 4).map(blobToDataUrl));
              const next = appendUniqueDataUrls(iRefImgs, urls, 4);
              setIRefImgs(next);
              await runAiBreakdown(next);
            }}
          />
          {iRefImgs.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap pt-0.5">
              {iRefImgs.map((url, idx) => (
                <div
                  key={idx}
                  className="relative w-14 h-14 rounded-lg overflow-hidden border border-[var(--border-strong)] bg-[var(--bg-surface)]"
                >
                  <img src={url} alt={`参考图 ${idx + 1}`} className="w-full h-full object-cover" />
                  <button
                    type="button"
                    title="移除参考图"
                    onClick={() => setIRefImgs((prev) => prev.filter((_, i) => i !== idx))}
                    className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/70 text-white flex items-center justify-center cursor-pointer"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold">得分点清单</span>
            <Button
              size="xs"
              onClick={() => {
                setCriteriaTouched(true);
                setICriteria([
                  ...iCriteria,
                  { unitLabel: '第 1 问', description: '', maxScore: '2', stepScore: '1' },
                ]);
              }}
            >
              <Plus className="w-3.5 h-3.5" /> 加一条得分点
            </Button>
          </div>
          {iCriteria.map((c, idx) => (
            <div key={idx} className="grid grid-cols-12 gap-2 items-center">
              <Input
                value={c.unitLabel}
                onChange={(e) => {
                  const next = [...iCriteria];
                  next[idx] = { ...c, unitLabel: e.target.value };
                  setICriteria(next);
                }}
                placeholder="小题"
                className="col-span-2 h-8 text-xs"
              />
              <Input
                value={c.description}
                onChange={(e) => {
                  const next = [...iCriteria];
                  next[idx] = { ...c, description: e.target.value };
                  setICriteria(next);
                }}
                placeholder="评分点描述（如：列出牛顿第二定律 F=ma）"
                className="col-span-6 h-8 text-xs"
              />
              <Input
                value={c.maxScore}
                onChange={(e) => {
                  setCriteriaTouched(true);
                  const next = [...iCriteria];
                  next[idx] = { ...c, maxScore: e.target.value };
                  setICriteria(next);
                }}
                placeholder="满分"
                className="col-span-2 h-8 text-xs tabular-nums"
              />
              <Input
                value={c.stepScore}
                onChange={(e) => {
                  const next = [...iCriteria];
                  next[idx] = { ...c, stepScore: e.target.value };
                  setICriteria(next);
                }}
                placeholder="步长"
                className="col-span-1 h-8 text-xs tabular-nums"
              />
              <Button
                size="xs"
                variant="danger-ghost"
                disabled={iCriteria.length <= 1}
                onClick={() => {
                  setCriteriaTouched(true);
                  setICriteria(iCriteria.filter((_, i) => i !== idx));
                }}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </Button>
            </div>
          ))}
        </div>
      </div>
    </Modal>
  );
}
