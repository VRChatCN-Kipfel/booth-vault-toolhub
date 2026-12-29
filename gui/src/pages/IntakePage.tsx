import { useRef, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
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
  padding: 4px;
  align-self: flex-start;
  border: 1px solid var(--bvt-border);
  border-radius: 8px;
  background: var(--bvt-surface2);
`;

const Tab = styled.button<{ $active: boolean }>`
  min-height: 32px;
  display: inline-flex;
  align-items: center;
  gap: var(--bvt-s2);
  padding: 0 var(--bvt-s4);
  border: 0;
  border-radius: 6px;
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


const TAB_DEFS: Array<{
  key: IntakeTab;
  icon: typeof Link2;
}> = [
  { key: 'links', icon: Link2 },
  { key: 'drag', icon: FolderInput },
  { key: 'search', icon: Search },
];

export function IntakePage({ tab }: { tab: IntakeTab }) {
  const { t } = useTranslation('tasks');
  const goTo = useUiStore((s) => s.goTo);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const tabs = TAB_DEFS.map((item) => ({
    ...item,
    label: t(`intake.tabs.${item.key}`),
    desc: t(`intake.desc.${item.key}`),
  }));
  const active = tabs.find((item) => item.key === tab) ?? tabs[0];

  const handleTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
    if (nextIndex === null) return;
    e.preventDefault();
    const nextTab = tabs[nextIndex];
    goTo(nextTab.key);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <Workbench data-tour="intake-workbench">
      <WorkbenchHead>
        <PageTitle title={t('intake.title')} desc={active.desc} />
        <Tabs data-tour="intake-tabs" role="tablist" aria-label={t('intake.tabsAriaLabel')}>
          {tabs.map((item, idx) => (
            <Tab
              key={item.key}
              ref={(el) => {
                tabRefs.current[idx] = el;
              }}
              type="button"
              role="tab"
              id={`intake-tab-${item.key}`}
              aria-selected={tab === item.key}
              aria-controls={`intake-panel-${item.key}`}
              tabIndex={tab === item.key ? 0 : -1}
              $active={tab === item.key}
              onClick={() => goTo(item.key)}
              onKeyDown={(e) => handleTabKeyDown(e, idx)}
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
