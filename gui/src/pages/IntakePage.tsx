import styled from 'styled-components';
import { FolderInput, Link2, Search } from 'lucide-react';
import { PageTitle } from '../components/PageTitle';
import { useUiStore, type IntakeTab } from '../store/uiStore';
import { LinksPage } from './LinksPage';
import { DragDropPage } from './DragDropPage';
import { SearchPage } from './SearchPage';

const Workbench = styled.main`
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
`;

const WorkbenchHead = styled.div`
  flex: none;
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s4);
  padding: var(--bvt-s5) var(--bvt-s6) 0;
  @media (max-width: 900px) {
    padding: var(--bvt-s4) var(--bvt-s4) 0;
  }
`;

const Tabs = styled.div`
  display: flex;
  align-items: center;
  gap: var(--bvt-s1);
  padding: var(--bvt-s1);
  align-self: flex-start;
  border: 1px solid var(--bvt-border);
  border-radius: var(--bvt-pill);
  background: var(--bvt-surface2);
`;

const Tab = styled.button<{ $active: boolean }>`
  min-height: 32px;
  display: inline-flex;
  align-items: center;
  gap: var(--bvt-s2);
  padding: 0 var(--bvt-s4);
  border: 0;
  border-radius: var(--bvt-pill);
  background: ${({ $active }) => ($active ? 'var(--bvt-surface)' : 'transparent')};
  color: ${({ $active }) => ($active ? 'var(--bvt-accent)' : 'var(--bvt-text2)')};
  box-shadow: ${({ $active }) => ($active ? 'var(--bvt-shadow-1)' : 'none')};
  font-size: var(--bvt-fz-md);
  cursor: pointer;
  transition:
    background-color calc(220ms / var(--bvt-anim)) var(--bvt-ease-in-out),
    color calc(220ms / var(--bvt-anim)) var(--bvt-ease-in-out),
    box-shadow calc(220ms / var(--bvt-anim)) var(--bvt-ease-in-out);
  svg { width: 15px; height: 15px; }
  &:hover { color: var(--bvt-text); }
`;

const Panels = styled.div`
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
`;

const TabPanel = styled.div`
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  &[hidden] { display: none; }
`;


const TABS: Array<{
  key: IntakeTab;
  label: string;
  icon: typeof Link2;
  desc: string;
}> = [
  {
    key: 'links',
    label: '批量链接',
    icon: Link2,
    desc: '粘贴商品链接、聊天记录或店铺地址，确认后下载免费文件；深链仍需单独确认。',
  },
  {
    key: 'drag',
    label: '文件入库',
    icon: FolderInput,
    desc: '从任意页面拖入目录或压缩包，由引擎逐个判定身份后再归档；也可点选文件。',
  },
  {
    key: 'search',
    label: '实验检索',
    icon: Search,
    desc: '没有 ID 的文件按名字检索，同名不同价或分差过小时由你人工选择。',
  },
];

export function IntakePage({ tab }: { tab: IntakeTab }) {
  const goTo = useUiStore((s) => s.goTo);
  const active = TABS.find((item) => item.key === tab) ?? TABS[0];
  return (
    <Workbench data-tour="intake-workbench">
      <WorkbenchHead>
        <PageTitle title="整理入库" desc={active.desc} />
        <Tabs data-tour="intake-tabs" role="tablist" aria-label="整理入库方式">
          {TABS.map((item) => (
            <Tab
              key={item.key}
              type="button"
              role="tab"
              id={`intake-tab-${item.key}`}
              aria-selected={tab === item.key}
              aria-controls={`intake-panel-${item.key}`}
              $active={tab === item.key}
              onClick={() => goTo(item.key)}
            >
              <item.icon aria-hidden />
              {item.label}
            </Tab>
          ))}
        </Tabs>
      </WorkbenchHead>
      <Panels>
        <TabPanel
          role="tabpanel"
          id="intake-panel-links"
          aria-labelledby="intake-tab-links"
          hidden={tab !== 'links'}
        >
          <LinksPage />
        </TabPanel>
        <TabPanel
          role="tabpanel"
          id="intake-panel-drag"
          aria-labelledby="intake-tab-drag"
          hidden={tab !== 'drag'}
        >
          <DragDropPage />
        </TabPanel>
        <TabPanel
          role="tabpanel"
          id="intake-panel-search"
          aria-labelledby="intake-tab-search"
          hidden={tab !== 'search'}
        >
          <SearchPage />
        </TabPanel>
      </Panels>
    </Workbench>
  );
}
