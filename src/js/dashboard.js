import { labelService } from './services/label-service.js';
import { tagService } from './services/tag-service.js';
import { classService } from './services/class-service.js';
import { taskService } from './services/task-service.js?v=2';
import { savedSearchService } from './services/saved-search-service.js';
import { workspaceService } from './services/workspace-service.js';
import { boardService } from './services/board-service.js?v=2';
import { DASHBOARD_PUNCH_OFFSETS, calculateOffsetDate } from './utils/date-utils.js';

export class Dashboard {
    constructor(uid, workspaceId, boardId, calendarInstance = null) {
        this.uid = uid;
        this.workspaceId = workspaceId;
        this.boardId = boardId;
        this.calendar = calendarInstance;

        this.labels = [];
        this.tags = [];
        this.classes = [];
        this.tasks = [];
        this.currentFilterDate = null; // Stored as YYYY-MM-DD
        this.currentFilterDateEnd = null; // End of range filter
        this.starFilter = false; // Only show starred tasks
        this.tagFilter = '';
        this.classFilter = '';
        this.searchQuery = ''; // Global search query
        this.currentView = 'active'; // 'active' or 'completed' or 'archived'
        this.completedTasks = []; // Cache for completed view
        this.archivedTasks = []; // Cache for archived view
        this.searchIncludeCompleted = false; // Search scope checkbox
        this.searchIncludeArchived = false; // Search scope checkbox
        this.searchCompletedTasks = []; // Completed tasks loaded for search
        this.searchArchivedTasks = []; // Archived tasks loaded for search
        this.savedSearches = []; // Saved per-workspace search states
        this.viewMode = 'buckets';
        this.gallery = {};
        this.gallerySearchCollapsed = new Map();
        this.collapseEmpty = false;
        this.galleryDrag = null;
        this.galleryRenderPending = false;
        this.tableGrouping = 'none';
        this.tableSecondaryGrouping = 'none';
        this.tableSort = 'dueDate';
        this.tableSortDirection = 'asc';
        this.tableSortScope = 'within';
        this.tableGroupSorts = {};
        this.collapsedTableGroups = new Set();
        this.collapsedTableSecondaryGroups = new Set();
        this.crossBucketDefault = 'move';
        this.tablePreferencesChanged = false;
        this.thisWeekFilter = false; // Persistent "This Week" filter
        this.pastDueFilter = false; // Persistent "Past Due" filter

        try {
            const savedSortMode = localStorage.getItem(`bucketSortMode_${this.boardId}`);
            this.bucketSortMode = savedSortMode ? JSON.parse(savedSortMode) : {}; // Per-label sort mode: 'manual' (default), 'name', 'date'
        } catch (e) {
            this.bucketSortMode = {};
        }

        this.unsubLabels = null;
        this.unsubTags = null;
        this.unsubClasses = null;
        this.unsubTasks = null;
        this.unsubSearchCompleted = null;
        this.unsubSearchArchived = null;
        this.unsubSavedSearches = null;

        this.gridEl = document.querySelector('.bucket-grid');

        // AbortController for cleaning up event listeners on destroy
        this._abortController = null;
    }

    init() {
        if (!this.gridEl) return;
        this._abortController?.abort();
        this._abortController = new AbortController();
        const { signal } = this._abortController;

        // Subscribe to Labels
        this.unsubLabels = labelService.subscribe(this.uid, this.workspaceId, (labels) => {
            this.labels = labels;
            this.render();
        });

        this.unsubGallery = boardService.subscribeGallery(this.uid, this.workspaceId, this.boardId, gallery => {
            this.gallery = gallery;
            if (this.viewMode === 'gallery') this.render();
        }, error => console.error('Unable to load Gallery layout:', error));

        // Subscribe to Tasks
        this.unsubTasks = taskService.subscribeActive(this.uid, this.workspaceId, this.boardId, (tasks) => {
            this.tasks = tasks;

            // Feed dates back to calendar
            if (this.calendar) {
                const dates = tasks.map(t => t.dueDate ? t.dueDate.split('T')[0] : null).filter(Boolean);
                this.calendar.setTaskDates(dates);
            }

            this.render();
        });
        this.unsubTags = tagService.subscribe(this.uid, this.workspaceId, (tags) => {
            this.tags = tags;
            this.syncTagFilter();
            this.renderSettingsTags();
            this.render();
        });
        this.unsubClasses = classService.subscribe(this.uid, this.workspaceId, (classes) => {
            this.classes = classes;
            this.syncClassFilter();
            this.render();
        });

        // Saved searches belong to the workspace, so they are available on every board in it.
        this.unsubSavedSearches = savedSearchService.subscribe(this.uid, this.workspaceId, (searches) => {
            this.savedSearches = searches;
            this.renderSavedSearches();
        });

        workspaceService.get(this.uid, this.workspaceId).then((workspace) => {
            if (signal.aborted) return;
            const tableView = workspace?.settings?.tableView;
            this.crossBucketDefault = workspace?.settings?.crossBucketDefault || this.crossBucketDefault;
            this.collapseEmpty = workspace?.settings?.collapseEmpty ?? false;
            if (!tableView || this.tablePreferencesChanged) {
                if (this.viewMode === 'gallery') this.render();
                return;
            }
            this.viewMode = tableView.viewMode || this.viewMode;
            this.tableGrouping = tableView.grouping || this.tableGrouping;
            this.tableSecondaryGrouping = tableView.secondaryGrouping || this.tableSecondaryGrouping;
            this.tableSort = tableView.sort || this.tableSort;
            this.tableSortDirection = tableView.direction || this.tableSortDirection;
            this.tableSortScope = tableView.sortScope || this.tableSortScope;
            this.render();
        }).catch(err => console.warn('Unable to load table view preferences:', err));

        // Listen for Calendar Filter Events
        document.addEventListener('filterTasksByDate', (e) => {
            if (e.detail.rangeStart && e.detail.rangeEnd) {
                // Range mode
                this.currentFilterDate = e.detail.rangeStart;
                this.currentFilterDateEnd = e.detail.rangeEnd;
            } else {
                // Single date mode
                this.currentFilterDate = e.detail.date;
                this.currentFilterDateEnd = null;
            }
            this.render();
            this.renderSavedSearches();
        }, { signal });

        this.setupEventListeners();
    }

    destroy() {
        if (this.unsubLabels) this.unsubLabels();
        if (this.unsubGallery) this.unsubGallery();
        this.bucketDragListeners?.abort();
        if (this.unsubTags) this.unsubTags();
        if (this.unsubClasses) this.unsubClasses();
        if (this.unsubTasks) this.unsubTasks();
        if (this.unsubCompletedTasks) this.unsubCompletedTasks();
        if (this.unsubArchivedTasks) this.unsubArchivedTasks();
        if (this.unsubSearchCompleted) this.unsubSearchCompleted();
        if (this.unsubSearchArchived) this.unsubSearchArchived();
        if (this.unsubSavedSearches) this.unsubSavedSearches();
        // Clean up all event listeners
        if (this._abortController) this._abortController.abort();
    }

    async persistTablePreferences() {
        try {
            await workspaceService.update(this.uid, this.workspaceId, {
                'settings.tableView': {
                    viewMode: this.viewMode,
                    grouping: this.tableGrouping,
                    secondaryGrouping: this.tableSecondaryGrouping,
                    sort: this.tableSort,
                    direction: this.tableSortDirection,
                    sortScope: this.tableSortScope
                }
            });
        } catch (err) {
            console.warn('Unable to save table view preferences:', err);
        }
    }

    syncTableControls() {
        const grouping = document.getElementById('table-grouping');
        const secondaryGrouping = document.getElementById('table-secondary-grouping');
        const tagFilter = document.getElementById('tag-filter');
        const classFilter = document.getElementById('class-filter');
        const sort = document.getElementById('table-sort');
        const sortScope = document.getElementById('table-sort-scope');
        const direction = document.getElementById('btn-table-sort-direction');
        const groupsSwitch = document.getElementById('table-groups-collapsed');
        for (const mode of ['buckets', 'table', 'gallery']) {
            const button = document.getElementById(`btn-view-${mode}`);
            const active = this.viewMode === mode;
            button?.classList.toggle('active', active);
            button?.setAttribute('aria-pressed', active);
        }
        const toolbar = document.getElementById('star-filter-bar');
        if (toolbar) toolbar.dataset.view = this.viewMode;
        if (grouping) { grouping.value = this.tableGrouping; grouping.disabled = this.viewMode !== 'table'; }
        this.syncTableSecondaryGrouping(secondaryGrouping);
        if (tagFilter) { tagFilter.value = this.tagFilter; tagFilter.disabled = false; }
        if (classFilter) { classFilter.value = this.classFilter; classFilter.disabled = false; }
        if (sort) { sort.value = this.tableSort; sort.disabled = this.viewMode !== 'table'; }
        if (sortScope) { sortScope.value = this.tableSortScope; sortScope.disabled = this.viewMode !== 'table'; }
        if (direction) {
            direction.disabled = this.viewMode !== 'table';
            direction.querySelector('span').textContent = this.tableSortDirection === 'asc' ? 'arrow_upward' : 'arrow_downward';
        }
        if (groupsSwitch) {
            groupsSwitch.disabled = this.viewMode === 'buckets';
            if (groupsSwitch.disabled) groupsSwitch.checked = false;
            groupsSwitch.setAttribute('aria-label', this.viewMode === 'gallery' ? 'Collapse all Gallery buckets' : 'Collapse all table groups');
        }
    }

    syncTableSecondaryGrouping(select = document.getElementById('table-secondary-grouping')) {
        if (!select) return;
        const optionsByPrimaryGroup = {
            date: [['bucket', 'Then by bucket'], ['tag', 'Then by tag']],
            bucket: [['date', 'Then by due date'], ['tag', 'Then by tag']],
            tag: [['date', 'Then by due date'], ['bucket', 'Then by bucket']]
        };
        const options = optionsByPrimaryGroup[this.tableGrouping] || [];
        if (!options.some(([value]) => value === this.tableSecondaryGrouping)) this.tableSecondaryGrouping = 'none';
        select.innerHTML = '<option value="none">Secondary: none</option>' + options
            .map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
        select.value = this.tableSecondaryGrouping;
        select.disabled = this.viewMode !== 'table' || options.length === 0;
    }

    getTableTasks() {
        let tasks = [...this.tasks];
        if (this.searchQuery && this.searchIncludeCompleted) tasks.push(...this.searchCompletedTasks);
        if (this.searchQuery && this.searchIncludeArchived) tasks.push(...this.searchArchivedTasks);

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const todayStr = today.toISOString().split('T')[0];
        const weekOut = new Date(today);
        weekOut.setDate(weekOut.getDate() + 4);
        const weekOutStr = weekOut.toISOString().split('T')[0];

        return tasks.filter(task => {
            // Parked tasks stay out of the normal table, but a matching parked
            // task must be discoverable when the user searches for it.
            if (task.parked === true && !this.searchQuery) return false;
            const date = task.dueDate?.split('T')[0];
            if (this.currentFilterDate && (!date || date < this.currentFilterDate || (this.currentFilterDateEnd ? date > this.currentFilterDateEnd : date !== this.currentFilterDate))) return false;
            if (this.thisWeekFilter && date && date > weekOutStr) return false;
            if (this.pastDueFilter && (!date || date >= todayStr)) return false;
            if (this.starFilter && !task.starred) return false;
            if (this.tagFilter && !(task.tags || []).includes(this.tagFilter)) return false;
            if (this.classFilter === '__none__' && task.classId) return false;
            if (this.classFilter && this.classFilter !== '__none__' && task.classId !== this.classFilter) return false;
            if (this.searchQuery && !this.filterTaskByQuery(task, this.searchQuery)) return false;
            return true;
        });
    }

    hasActiveTaskFilters() {
        return Boolean(
            this.searchQuery ||
            this.currentFilterDate ||
            this.thisWeekFilter ||
            this.pastDueFilter ||
            this.starFilter
            || this.tagFilter
            || this.classFilter
        );
    }

    getTaskBucket(task) {
        const label = (task.labels || []).map(id => this.labels.find(item => item.id === id)).find(Boolean);
        return label || { id: '', name: 'No Label', color: 'var(--text-muted)' };
    }

    getTaskTags(task) {
        return (task.tags || []).map(id => this.tags.find(tag => tag.id === id)).filter(Boolean);
    }

    getTaskClass(task) {
        return this.classes.find(item => item.id === task.classId) || null;
    }

    syncTagFilter() {
        const select = document.getElementById('tag-filter');
        if (!select) return;
        const previous = this.tagFilter;
        select.innerHTML = '<option value="">All tags</option>' + this.tags
            .map(tag => `<option value="${this.escapeHtml(tag.id)}">${this.escapeHtml(tag.name)}</option>`).join('');
        if (!this.tags.some(tag => tag.id === previous)) this.tagFilter = '';
        select.value = this.tagFilter;
    }

    syncClassFilter() {
        const select = document.getElementById('class-filter');
        const previous = this.classFilter;
        if (previous && previous !== '__none__' && !this.classes.some(item => item.id === previous)) this.classFilter = '';
        if (select) {
            select.innerHTML = '<option value="">All classes</option><option value="__none__">No class</option>' + this.classes
                .map(item => `<option value="${this.escapeHtml(item.id)}">● ${this.escapeHtml(item.name)}</option>`).join('');
            select.value = this.classFilter;
        }
        this.renderClassFilterIcons();
    }

    renderClassFilterIcons() {
        const container = document.getElementById('class-filter-icons');
        if (!container) return;
        container.innerHTML = this.classes.map(item => {
            const color = this.escapeHtml(item.color || '#8b5cf6');
            const selected = this.classFilter === item.id;
            return `<button class="class-filter-icon ${selected ? 'active' : ''}" type="button" data-class-id="${this.escapeHtml(item.id)}" style="--class-color:${color};" aria-pressed="${selected}" title="${this.escapeHtml(item.name)}"><span class="class-filter-icon-dot"></span><span class="class-filter-icon-name">${this.escapeHtml(item.name)}</span></button>`;
        }).join('');
        container.querySelectorAll('[data-class-id]').forEach(button => {
            button.addEventListener('click', () => {
                this.classFilter = this.classFilter === button.dataset.classId ? '' : button.dataset.classId;
                const select = document.getElementById('class-filter');
                if (select) select.value = this.classFilter;
                this.renderClassFilterIcons();
                this.render();
            });
        });
    }

    renderSettingsTags() {
        const list = document.getElementById('settings-tag-list');
        if (!list) return;
        if (!this.tags.length) {
            list.innerHTML = '<span class="settings-row-desc">No task tags yet.</span>';
            return;
        }
        list.innerHTML = this.tags.map(tag => `<div class="settings-tag-row"><span class="task-table-label"><span class="task-table-label-dot" style="background:${this.escapeHtml(tag.color || '#0ea5e9')};"></span><span class="tag-name">${this.escapeHtml(tag.name)}</span></span><button class="btn-icon" type="button" data-tag-action="rename" data-tag-id="${this.escapeHtml(tag.id)}" title="Rename tag"><span class="material-symbols-outlined">edit</span></button><button class="btn-icon" type="button" data-tag-action="color" data-tag-id="${this.escapeHtml(tag.id)}" title="Change tag color"><span class="material-symbols-outlined">palette</span></button><button class="btn-icon" type="button" data-tag-action="delete" data-tag-id="${this.escapeHtml(tag.id)}" title="Delete tag" style="color:var(--danger)"><span class="material-symbols-outlined">delete</span></button></div>`).join('');
    }

    getDateGroup(task) {
        const date = task.dueDate?.split('T')[0];
        if (!date) return { key: 'no-date', name: 'No due date', dropDate: null };
        const now = new Date(); now.setHours(0, 0, 0, 0);
        const today = now.toISOString().split('T')[0];
        const tomorrowDate = new Date(now); tomorrowDate.setDate(now.getDate() + 1);
        const tomorrow = tomorrowDate.toISOString().split('T')[0];
        if (date < today) return { key: 'overdue', name: 'Overdue', dropDate: null };
        if (date === today) return { key: 'today', name: 'Today', dropDate: today };
        if (date === tomorrow) return { key: 'tomorrow', name: 'Tomorrow', dropDate: tomorrow };
        const endOfWeek = new Date(now); endOfWeek.setDate(now.getDate() + (6 - now.getDay()));
        const nextWeekEnd = new Date(endOfWeek); nextWeekEnd.setDate(endOfWeek.getDate() + 7);
        const endMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0);
        const endNextMonth = new Date(now.getFullYear(), now.getMonth() + 2, 0);
        // A date-group drop always uses the Monday that starts the destination
        // period. This keeps dragging between table groups fast and predictable.
        if (date <= endOfWeek.toISOString().split('T')[0]) return { key: 'this-week', name: 'This Week', dropDate: this.getWeekMonday(now) };
        if (date <= nextWeekEnd.toISOString().split('T')[0]) return { key: 'next-week', name: 'Next Week', dropDate: this.getNextMonday() };
        // This group begins after Next Week, so its first weekly category is the
        // Monday immediately following that group.
        const thisMonthStart = new Date(nextWeekEnd);
        thisMonthStart.setDate(thisMonthStart.getDate() + 1);
        if (date <= endMonth.toISOString().split('T')[0]) return { key: 'this-month', name: 'This Month', dropDate: this.getWeekMonday(thisMonthStart) };
        if (date <= endNextMonth.toISOString().split('T')[0]) {
            const nextMonthStart = new Date(now.getFullYear(), now.getMonth() + 1, 1);
            return { key: 'next-month', name: 'Next Month', dropDate: this.getFirstMondayOfMonth(nextMonthStart) };
        }
        return { key: 'later', name: 'Later', dropDate: null };
    }

    getWeekMonday(referenceDate) {
        const date = new Date(referenceDate);
        date.setHours(0, 0, 0, 0);
        const daysSinceMonday = (date.getDay() + 6) % 7;
        date.setDate(date.getDate() - daysSinceMonday);
        return date.toISOString().split('T')[0];
    }

    getNextMonday() {
        const date = new Date(); date.setHours(0, 0, 0, 0);
        const days = ((8 - date.getDay()) % 7) || 7;
        date.setDate(date.getDate() + days);
        return date.toISOString().split('T')[0];
    }

    getFirstMondayOfMonth(monthStart) {
        const date = new Date(monthStart);
        date.setHours(0, 0, 0, 0);
        date.setDate(date.getDate() + ((8 - date.getDay()) % 7));
        return date.toISOString().split('T')[0];
    }

    sortTableTasks(tasks, sortBy = this.tableSort, sortDirection = this.tableSortDirection) {
        const direction = sortDirection === 'asc' ? 1 : -1;
        return [...tasks].sort((a, b) => {
            let aValue, bValue;
            if (sortBy === 'title') { aValue = a.title || ''; bValue = b.title || ''; }
            else if (sortBy === 'activity') { aValue = a.comments?.length || 0; bValue = b.comments?.length || 0; }
            else if (sortBy === 'bucket') { aValue = this.getTaskBucket(a).name; bValue = this.getTaskBucket(b).name; }
            else if (sortBy === 'tag') {
                const aTags = this.getTaskTags(a).map(tag => tag.name).sort((x, y) => x.localeCompare(y));
                const bTags = this.getTaskTags(b).map(tag => tag.name).sort((x, y) => x.localeCompare(y));
                // Keep untagged tasks together at the end when sorting A–Z so a
                // Tags-header click has an obvious, useful result.
                if (!aTags.length || !bTags.length) {
                    if (!aTags.length && !bTags.length) return 0;
                    return (!aTags.length ? 1 : -1) * direction;
                }
                aValue = aTags.join(', '); bValue = bTags.join(', ');
            }
            else if (sortBy === 'class') {
                const aClass = this.getTaskClass(a);
                const bClass = this.getTaskClass(b);
                if (!aClass || !bClass) {
                    if (!aClass && !bClass) return 0;
                    return (!aClass ? 1 : -1) * direction;
                }
                aValue = aClass.name; bValue = bClass.name;
            }
            else if (sortBy === 'createdAt') { aValue = a.createdAt?.seconds || 0; bValue = b.createdAt?.seconds || 0; }
            else if (sortBy === 'files') { aValue = a.attachments?.length || 0; bValue = b.attachments?.length || 0; }
            else if (sortBy === 'starred') { aValue = a.starred ? 1 : 0; bValue = b.starred ? 1 : 0; }
            else { aValue = a.dueDate?.split('T')[0] || '9999-12-31'; bValue = b.dueDate?.split('T')[0] || '9999-12-31'; }
            return String(aValue).localeCompare(String(bValue), undefined, { numeric: true }) * direction;
        });
    }

    getTableGroupColor(group) {
        if (group.bucket?.color) return group.bucket.color;
        if (group.tag?.color) return group.tag.color;
        return {
            overdue: 'var(--danger)', today: 'var(--accent)', tomorrow: '#8b5cf6',
            'this-week': '#0ea5e9', 'next-week': '#14b8a6', 'this-month': '#f59e0b',
            'next-month': '#ec4899', later: 'var(--text-muted)', 'no-date': 'var(--text-muted)'
        }[group.key] || 'var(--accent)';
    }

    getTableGroups(tasks, grouping) {
        const groups = new Map();
        tasks.forEach(task => {
            let taskGroups = [{ key: 'all', name: 'All tasks', dropDate: null }];
            if (grouping === 'bucket') {
                const bucket = this.getTaskBucket(task);
                taskGroups = [{ key: `bucket:${bucket.id}`, name: bucket.name, bucket }];
            } else if (grouping === 'date') {
                taskGroups = [this.getDateGroup(task)];
            } else if (grouping === 'tag') {
                const tags = this.getTaskTags(task);
                taskGroups = tags.length ? tags.map(tag => ({ key: `tag:${tag.id}`, name: tag.name, tag })) : [{ key: 'tag:untagged', name: 'Untagged' }];
            }
            taskGroups.forEach(group => {
                if (!groups.has(group.key)) groups.set(group.key, { ...group, tasks: [] });
                groups.get(group.key).tasks.push(task);
            });
        });
        return groups;
    }

    sortTableGroups(groups, grouping, forceGroupOrder = false) {
        const groupList = [...groups.values()];
        if (grouping === 'date') {
            const dateOrder = ['overdue', 'today', 'tomorrow', 'this-week', 'next-week', 'this-month', 'next-month', 'later', 'no-date'];
            groupList.sort((a, b) => dateOrder.indexOf(a.key) - dateOrder.indexOf(b.key));
        } else if ((grouping === 'bucket' || grouping === 'tag') && (this.tableSortScope === 'within' || forceGroupOrder)) {
            groupList.sort((a, b) => a.name.localeCompare(b.name));
        }
        return groupList;
    }

    getGroupSortIndicator(groupKey, sortBy) {
        const current = this.tableGroupSorts[groupKey];
        return current?.sortBy === sortBy ? (current.direction === 'asc' ? ' ↑' : ' ↓') : '';
    }

    getCommentText(comment) {
        const holder = document.createElement('div');
        holder.innerHTML = comment.content || comment.text || '';
        return holder.textContent?.trim() || '';
    }

    formatActivityDate(value) {
        if (!value) return '';
        const date = value?.toDate ? value.toDate() : new Date(value);
        return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    }

    renderActivityComment(comment, index) {
        return `<article class="task-activity-modal-comment" data-comment-index="${index}"><div class="task-activity-comment-meta"><time>${this.formatActivityDate(comment.createdAt)}</time><button type="button" class="btn-edit-activity-comment" title="Edit comment"><span class="material-symbols-outlined">edit</span></button></div><div class="task-activity-modal-content">${comment.content || comment.text || '<em>Attachment or formatted comment</em>'}</div></article>`;
    }

    bindRichCommentEditor(toolbar, editor) {
        toolbar.querySelector('[data-format="bold"]').addEventListener('mousedown', event => {
            event.preventDefault();
            editor.focus();
            document.execCommand('bold');
        });
        toolbar.querySelector('[data-format="highlight"]').addEventListener('mousedown', event => {
            event.preventDefault();
            editor.focus();
            document.execCommand('hiliteColor', false, '#fef08a');
        });
        toolbar.querySelector('[data-format="link"]').addEventListener('mousedown', event => {
            event.preventDefault();
            const url = window.prompt('Enter the link URL:');
            if (!url) return;
            editor.focus();
            document.execCommand('createLink', false, url);
        });
    }

    openCommentPreview(task, anchor) {
        document.querySelector('.task-activity-modal-overlay')?._closeActivityModal?.();
        const comments = [...(task.comments || [])].reverse();
        const overlay = document.createElement('div');
        overlay.className = 'task-activity-modal-overlay';
        overlay.innerHTML = `<section class="task-activity-modal" role="dialog" aria-modal="true" aria-label="Activity and comments"><header><div><div class="task-activity-modal-eyebrow">Activity & comments</div><h3>${this.escapeHtml(task.title)}</h3></div><button type="button" class="btn-icon" aria-label="Close comments"><span class="material-symbols-outlined">close</span></button></header><div class="task-activity-modal-list">${comments.length ? comments.map(comment => this.renderActivityComment(comment, task.comments.indexOf(comment))).join('') : '<p class="task-table-muted">No comments yet.</p>'}</div><form class="task-activity-comment-form"><div class="task-activity-rich-toolbar"><button type="button" data-format="bold" title="Bold"><span class="material-symbols-outlined">format_bold</span></button><button type="button" data-format="highlight" title="Highlight"><span class="material-symbols-outlined">ink_highlighter</span></button><button type="button" data-format="link" title="Add link"><span class="material-symbols-outlined">link</span></button></div><div class="task-activity-rich-editor" contenteditable="true" role="textbox" aria-label="New comment" data-placeholder="Add a comment…"></div><button class="btn btn-primary btn-sm" type="submit"><span class="material-symbols-outlined">send</span> Add comment</button></form></section>`;
        const close = () => {
            document.removeEventListener('keydown', closeOnEscape, true);
            overlay.remove();
        };
        const closeOnEscape = (event) => {
            if (event.key !== 'Escape') return;
            // This dialog uses the shared image lightbox.  Because this handler
            // listens during capture, it runs before the task-detail lightbox
            // handler; close the lightbox here so Escape does not also dismiss
            // the comments dialog beneath it.
            const lightbox = document.getElementById('image-lightbox');
            if (lightbox?.style.display !== 'none') {
                event.preventDefault();
                event.stopImmediatePropagation();
                lightbox.style.display = 'none';
                const lightboxImage = document.getElementById('lightbox-image');
                if (lightboxImage) lightboxImage.src = '';
                return;
            }
            event.preventDefault();
            event.stopImmediatePropagation();
            close();
        };
        overlay._closeActivityModal = close;
        overlay.querySelector('button').addEventListener('click', close);
        overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
        document.addEventListener('keydown', closeOnEscape, true);
        overlay.querySelectorAll('.task-activity-modal-content img').forEach(image => {
            image.style.cursor = 'zoom-in';
            image.addEventListener('click', () => {
                const lightbox = document.getElementById('image-lightbox');
                const lightboxImage = document.getElementById('lightbox-image');
                if (lightbox && lightboxImage) {
                    lightboxImage.src = image.src;
                    lightbox.style.display = 'flex';
                }
            });
        });
        overlay.querySelectorAll('.btn-edit-activity-comment').forEach(button => {
            button.addEventListener('click', () => {
                const entry = button.closest('.task-activity-modal-comment');
                const index = Number(entry.dataset.commentIndex);
                const comment = task.comments?.[index];
                if (!comment) return;
                entry.innerHTML = `<div class="task-activity-rich-toolbar"><button type="button" data-format="bold" title="Bold"><span class="material-symbols-outlined">format_bold</span></button><button type="button" data-format="highlight" title="Highlight"><span class="material-symbols-outlined">ink_highlighter</span></button><button type="button" data-format="link" title="Add link"><span class="material-symbols-outlined">link</span></button></div><div class="task-activity-rich-editor" contenteditable="true">${comment.content || comment.text || ''}</div><div class="task-activity-edit-actions"><button class="btn btn-primary btn-sm" type="button" data-action="save">Save</button><button class="btn btn-outline btn-sm" type="button" data-action="cancel">Cancel</button></div>`;
                const editor = entry.querySelector('.task-activity-rich-editor');
                this.bindRichCommentEditor(entry.querySelector('.task-activity-rich-toolbar'), editor);
                editor.focus();
                entry.querySelector('[data-action="cancel"]').addEventListener('click', () => this.openCommentPreview(task));
                entry.querySelector('[data-action="save"]').addEventListener('click', async () => {
                    const content = editor.innerHTML.trim();
                    if (!content || content === '<br>') return;
                    try {
                        task.comments[index] = { ...comment, content };
                        await taskService.update(this.uid, this.workspaceId, this.boardId, task.id, { comments: task.comments });
                        this.openCommentPreview(task);
                    } catch (error) {
                        console.error('Failed to edit comment from table view:', error);
                        window.alert('Could not save the comment. Please try again.');
                    }
                });
            });
        });
        const commentForm = overlay.querySelector('.task-activity-comment-form');
        const newCommentEditor = commentForm.querySelector('.task-activity-rich-editor');
        this.bindRichCommentEditor(commentForm.querySelector('.task-activity-rich-toolbar'), newCommentEditor);
        commentForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const editor = form.querySelector('.task-activity-rich-editor');
            const submit = form.querySelector('button[type="submit"]');
            const content = editor.innerHTML.trim();
            if (!content || content === '<br>') return;
            const comment = {
                id: globalThis.crypto?.randomUUID?.() || `comment-${Date.now()}`,
                content,
                createdAt: new Date().toISOString()
            };
            submit.disabled = true;
            try {
                const updatedComments = [...(task.comments || []), comment];
                await taskService.update(this.uid, this.workspaceId, this.boardId, task.id, { comments: updatedComments });
                task.comments = updatedComments;
                const list = overlay.querySelector('.task-activity-modal-list');
                list.querySelector('.task-table-muted')?.remove();
                this.openCommentPreview(task);
            } catch (error) {
                console.error('Failed to add comment from table view:', error);
                window.alert('Could not add the comment. Please try again.');
            } finally {
                submit.disabled = false;
            }
        });
        document.body.appendChild(overlay);
    }

    openTaskMetadataEditor(task, field) {
        const isTags = field === 'tags';
        const items = isTags ? this.tags : this.classes;
        const selectedIds = isTags ? new Set(task.tags || []) : new Set(task.classId ? [task.classId] : []);
        const label = isTags ? 'Tags' : 'Class';
        const fieldName = isTags ? 'tag' : 'class';
        const optionsHtml = isTags
            ? items.map(item => `<label class="task-metadata-option"><input type="checkbox" value="${this.escapeHtml(item.id)}" ${selectedIds.has(item.id) ? 'checked' : ''}><span class="task-table-label-dot" style="background:${this.escapeHtml(item.color || '#0ea5e9')};"></span><span>${this.escapeHtml(item.name)}</span></label>`).join('')
            : `<label class="task-metadata-option"><input type="radio" name="task-class" value="" ${!task.classId ? 'checked' : ''}><span>No class</span></label>${items.map(item => `<label class="task-metadata-option"><input type="radio" name="task-class" value="${this.escapeHtml(item.id)}" ${selectedIds.has(item.id) ? 'checked' : ''}><span class="task-table-label-dot" style="background:${this.escapeHtml(item.color || '#8b5cf6')};"></span><span>${this.escapeHtml(item.name)}</span></label>`).join('')}`;
        const overlay = document.createElement('div');
        overlay.className = 'task-metadata-modal-overlay';
        overlay.innerHTML = `<section class="task-metadata-modal" role="dialog" aria-modal="true" aria-label="Edit task ${fieldName}"><header><div><div class="task-activity-modal-eyebrow">Task ${fieldName}</div><h3>${this.escapeHtml(task.title)}</h3></div><button type="button" class="btn-icon" aria-label="Close ${fieldName} editor"><span class="material-symbols-outlined">close</span></button></header><form><div class="task-metadata-options">${optionsHtml}</div><details class="task-metadata-create"><summary>New ${fieldName}</summary><div><input class="form-input" name="new-name" maxlength="60" placeholder="${isTags ? 'Tag' : 'Class'} name"><input name="new-color" type="color" value="${isTags ? '#0ea5e9' : '#8b5cf6'}" aria-label="${label} color"></div></details><footer><button type="button" class="btn btn-outline task-metadata-cancel">Cancel</button><button type="submit" class="btn btn-primary">Save ${label}</button></footer></form></section>`;
        const close = () => {
            document.removeEventListener('keydown', onKeydown, true);
            overlay.remove();
        };
        const onKeydown = event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopImmediatePropagation();
                close();
            }
        };
        overlay.querySelector('header button').addEventListener('click', close);
        overlay.querySelector('.task-metadata-cancel').addEventListener('click', close);
        overlay.addEventListener('click', event => { if (event.target === overlay) close(); });
        overlay.querySelector('form').addEventListener('submit', async event => {
            event.preventDefault();
            const form = event.currentTarget;
            const submit = form.querySelector('button[type="submit"]');
            const newName = form.elements['new-name'].value.trim();
            const newColor = form.elements['new-color'].value;
            try {
                submit.disabled = true;
                let newItem = null;
                if (newName) {
                    const existing = items.find(item => item.name.toLowerCase() === newName.toLowerCase());
                    newItem = existing || await (isTags ? tagService.create(this.uid, this.workspaceId, newName, newColor) : classService.create(this.uid, this.workspaceId, newName, newColor));
                    if (!existing) items.push(newItem);
                }
                const value = isTags
                    ? [...form.querySelectorAll('input[type="checkbox"]:checked')].map(input => input.value)
                    : form.querySelector('input[name="task-class"]:checked')?.value || null;
                const updates = isTags
                    ? { tags: newItem ? [...new Set([...value, newItem.id])] : value }
                    : { classId: newItem?.id || value };
                await taskService.update(this.uid, this.workspaceId, this.boardId, task.id, updates);
                Object.assign(task, updates);
                close();
                this.renderTableView();
            } catch (error) {
                console.error(`Failed to save task ${fieldName} from table view:`, error);
                window.alert(`Could not save the task ${fieldName}. Please try again.`);
            } finally {
                submit.disabled = false;
            }
        });
        document.addEventListener('keydown', onKeydown, true);
        document.body.appendChild(overlay);
    }

    renderTableView() {
        this.gridEl.innerHTML = '';
        this.gridEl.classList.add('table-view');
        this.renderParkedTasksTray();
        this.renderParkedLabels([]);
        this.syncTableControls();

        const tasks = this.tableSortScope === 'overall' ? this.sortTableTasks(this.getTableTasks()) : this.getTableTasks();
        const groups = this.getTableGroups(tasks, this.tableGrouping);
        if (groups.size === 0) groups.set('empty', { key: 'empty', name: 'No matching tasks', tasks: [] });

        const view = document.createElement('div');
        view.className = 'table-view';
        const groupList = this.sortTableGroups(groups, this.tableGrouping);
        groupList.forEach(group => {
            const hasSecondaryGroups = this.tableSecondaryGrouping !== 'none' && group.tasks.length > 0;
            const secondaryGroups = hasSecondaryGroups
                ? this.sortTableGroups(this.getTableGroups(group.tasks, this.tableSecondaryGrouping), this.tableSecondaryGrouping, true)
                : [];
            const groupSort = this.tableGroupSorts[group.key];
            if (!hasSecondaryGroups) {
                if (groupSort) group.tasks = this.sortTableTasks(group.tasks, groupSort.sortBy, groupSort.direction);
                else if (this.tableSortScope === 'within') group.tasks = this.sortTableTasks(group.tasks);
            }
            const tableRows = hasSecondaryGroups
                ? secondaryGroups.flatMap(secondaryGroup => {
                    const secondaryCollapseKey = `${group.key}::${secondaryGroup.key}`;
                    const sortedTasks = this.tableSortScope === 'within'
                        ? this.sortTableTasks(secondaryGroup.tasks, groupSort?.sortBy || this.tableSort, groupSort?.direction || this.tableSortDirection)
                        : secondaryGroup.tasks;
                    return sortedTasks.map((task, index) => ({
                        task,
                        secondaryGroup: index === 0 ? secondaryGroup : null,
                        secondaryCollapseKey,
                        secondaryCollapsed: this.collapsedTableSecondaryGroups.has(secondaryCollapseKey)
                    }));
                })
                : group.tasks.map(task => ({ task, secondaryGroup: null }));
            const section = document.createElement('section');
            section.className = 'table-group';
            section.dataset.groupKey = group.key;
            section.dataset.dropDate = group.dropDate ?? '';
            section.dataset.bucketId = group.bucket?.id || '';
            section.dataset.tagId = group.tag?.id || '';
            section.style.setProperty('--table-group-color', this.getTableGroupColor(group));
            const mainCollapsed = this.collapsedTableGroups.has(group.key);
            section.classList.toggle('table-group-collapsed', mainCollapsed);
            section.innerHTML = `<div class="table-group-header"><div class="table-group-heading"><button type="button" class="btn-icon btn-toggle-table-group" data-group-key="${this.escapeHtml(group.key)}" aria-expanded="${!mainCollapsed}" aria-label="${mainCollapsed ? 'Expand group' : 'Collapse group'}" title="${mainCollapsed ? 'Expand group' : 'Collapse group'}">${mainCollapsed ? '▸' : '▾'}</button><span>${this.escapeHtml(group.name)}</span></div><div class="table-group-header-actions"><form class="table-group-add-form"><input type="text" placeholder="Add task…" aria-label="Add a task to ${this.escapeHtml(group.name)}"><button type="submit" class="btn-icon" title="Open full task editor"><span class="material-symbols-outlined">add</span></button></form><span class="task-count">${group.tasks.length}</span></div></div><table class="task-table"><thead><tr><th><button class="table-column-sort" data-sort="dueDate">Due${this.getGroupSortIndicator(group.key, 'dueDate')}</button></th><th><button class="table-column-sort" data-sort="starred">Star${this.getGroupSortIndicator(group.key, 'starred')}</button></th><th><button class="table-column-sort" data-sort="bucket">Bucket${this.getGroupSortIndicator(group.key, 'bucket')}</button></th><th class="task-table-tags"><button class="table-column-sort" data-sort="tag">Tags${this.getGroupSortIndicator(group.key, 'tag')}</button></th><th class="task-table-class"><button class="table-column-sort" data-sort="class">Class${this.getGroupSortIndicator(group.key, 'class')}</button></th><th><button class="table-column-sort" data-sort="title">Task${this.getGroupSortIndicator(group.key, 'title')}</button></th><th class="table-activity-column"><button class="table-column-sort" data-sort="activity">Activity & comments${this.getGroupSortIndicator(group.key, 'activity')}</button></th><th class="table-date-punch-column">Set date</th><th><button class="table-column-sort" data-sort="files">Files${this.getGroupSortIndicator(group.key, 'files')}</button></th></thead><tbody></tbody></table>`;
            const body = section.querySelector('tbody');
            tableRows.forEach(({ task, secondaryGroup, secondaryCollapseKey, secondaryCollapsed }) => {
                if (secondaryGroup) {
                    const secondaryHeader = document.createElement('tr');
                    secondaryHeader.className = 'table-secondary-row';
                    secondaryHeader.dataset.grouping = this.tableSecondaryGrouping;
                    secondaryHeader.dataset.groupKey = secondaryGroup.key;
                    secondaryHeader.dataset.dropDate = secondaryGroup.dropDate ?? '';
                    secondaryHeader.dataset.bucketId = secondaryGroup.bucket?.id || '';
                    secondaryHeader.dataset.tagId = secondaryGroup.tag?.id || '';
                    secondaryHeader.dataset.collapseKey = secondaryCollapseKey;
                    secondaryHeader.innerHTML = `<td colspan="9"><div class="table-secondary-group-header"><div class="table-group-heading"><button type="button" class="btn-icon btn-toggle-table-secondary-group" data-collapse-key="${this.escapeHtml(secondaryCollapseKey)}" aria-expanded="${!secondaryCollapsed}" aria-label="${secondaryCollapsed ? 'Expand group' : 'Collapse group'}" title="${secondaryCollapsed ? 'Expand group' : 'Collapse group'}">${secondaryCollapsed ? '▸' : '▾'}</button><span>${this.escapeHtml(secondaryGroup.name)}</span></div><div class="table-secondary-group-header-actions"><form class="table-secondary-add-form"><input type="text" placeholder="Add task…" aria-label="Add a task to ${this.escapeHtml(secondaryGroup.name)}"><button type="submit" class="btn-icon" title="Open full task editor"><span class="material-symbols-outlined">add</span></button></form><span class="task-count">${secondaryGroup.tasks.length}</span></div></div></td>`;
                    body.appendChild(secondaryHeader);
                }
                // Completed search results come from a separate Firestore subscription.
                // Use that source list to mark the row, so the visual treatment stays
                // correct even when a legacy task record has an inconsistent flag.
                const isCompletedSearchResult = this.searchIncludeCompleted
                    && this.searchCompletedTasks.some(completedTask => completedTask.id === task.id);
                const bucket = this.getTaskBucket(task);
                const tags = this.getTaskTags(task);
                const tagNames = tags.map(tag => tag.name).join(', ');
                const tagHtml = tags.length ? `<span class="task-table-label" title="${this.escapeHtml(tagNames)}"><span class="task-table-label-dot" style="background:${this.escapeHtml(tags[0].color || '#0ea5e9')};"></span><span class="task-table-tag-text">${this.escapeHtml(tagNames)}</span></span>` : '<span class="task-table-muted">—</span>';
                const taskClass = this.getTaskClass(task);
                const classHtml = taskClass ? `<span class="task-table-label"><span class="task-table-label-dot" style="background:${this.escapeHtml(taskClass.color || '#8b5cf6')};"></span><span class="task-table-tag-text">${this.escapeHtml(taskClass.name)}</span></span>` : '';
                const row = document.createElement('tr');
                row.className = `task-table-row${isCompletedSearchResult ? ' task-table-row-completed' : ''}${secondaryCollapsed ? ' table-secondary-collapsed' : ''}`;
                row.draggable = !task.completed && !task.archived;
                row.dataset.taskId = task.id;
                if (secondaryCollapseKey) row.dataset.secondaryCollapseKey = secondaryCollapseKey;
                const commentCount = task.comments?.length || 0;
                const latestComment = commentCount ? this.getCommentText(task.comments[commentCount - 1]) : '';
                const parkedLabel = task.parked === true ? ' <span class="task-table-muted">(Parked)</span>' : '';
                row.innerHTML = `<td class="task-table-due ${task.dueDate ? '' : 'task-table-muted'}">${task.dueDate ? this.formatDate(task.dueDate) : 'No date'}</td><td class="task-table-star"><button class="btn-icon btn-complete-task" data-task-id="${task.id}" title="Complete task"><span class="material-symbols-outlined" style="font-size:16px;">check_circle</span></button><button class="btn-icon btn-star-card ${task.starred ? 'starred' : ''}" data-task-id="${task.id}" title="${task.starred ? 'Remove star' : 'Star task'}"><span class="material-symbols-outlined" style="font-size:16px;">star</span></button></td><td><span class="task-table-label"><span class="task-table-label-dot" style="background:${bucket.color};"></span>${this.escapeHtml(bucket.name)}</span></td><td class="task-table-tags"><button type="button" class="btn-task-metadata" data-task-id="${task.id}" data-field="tags" title="Edit task tags">${tagHtml}</button></td><td class="task-table-class"><button type="button" class="btn-task-metadata" data-task-id="${task.id}" data-field="class" title="Edit task class">${classHtml || '<span class="task-table-muted">—</span>'}</button></td><td class="task-table-title${isCompletedSearchResult ? ' task-table-title-completed' : ''}">${this.escapeHtml(task.title)}${parkedLabel}</td><td class="task-table-activity"><button type="button" class="btn-task-activity" data-task-id="${task.id}" title="View activity and comments">${commentCount ? `${commentCount} comment${commentCount === 1 ? '' : 's'}${latestComment ? ` · ${this.escapeHtml(latestComment)}` : ''}` : 'Add/view comments'}</button></td><td class="task-table-date-punches"><div class="date-punches">${DASHBOARD_PUNCH_OFFSETS.map(offset => `<button type="button" class="btn-date-punch table-date-punch" data-task-id="${task.id}" data-offset="${offset}" title="Set due date to ${offset}">${offset}</button>`).join('')}</div></td><td class="task-table-files">${task.attachments?.length ? '📎' : ''}</td>`;
                row.addEventListener('click', (event) => { if (!event.target.closest('button') && window.currentTaskModal) window.currentTaskModal.open(task.id); });
                body.appendChild(row);
            });
            view.appendChild(section);
        });
        this.gridEl.appendChild(view);
        const groupsSwitch = document.getElementById('table-groups-collapsed');
        if (groupsSwitch) {
            const groupSections = [...view.querySelectorAll('.table-group')];
            groupsSwitch.checked = groupSections.length > 0 && groupSections.every(group => this.collapsedTableGroups.has(group.dataset.groupKey));
        }
        if (this.hasActiveTaskFilters()) {
            const counter = document.createElement('div');
            counter.className = 'table-results-counter';
            counter.setAttribute('role', 'status');
            counter.textContent = `Showing ${tasks.length} matching task${tasks.length === 1 ? '' : 's'}`;
            this.gridEl.appendChild(counter);
        }
        this.bindTableEvents();
    }

    async openTableTaskEditor(title, groups) {
        const bucketGroup = groups.find(group => group.grouping === 'bucket');
        const tagGroup = groups.find(group => group.grouping === 'tag');
        const dateGroup = groups.find(group => group.grouping === 'date');
        const dueDate = dateGroup ? await this.getTableGroupDueDate(dateGroup, 'date') : null;
        if (dueDate === undefined) return false;
        if (!window.currentTaskModal) throw new Error('Task editor is not available.');

        await window.currentTaskModal.open(
            null,
            bucketGroup?.bucket?.id || null,
            tagGroup?.tag?.id || null,
            this.classFilter === '__none__' ? null : this.classFilter
        );
        window.currentTaskModal.titleInput.value = title;
        if (dateGroup) {
            window.currentTaskModal.dateInput.value = dueDate || '';
            window.currentTaskModal.renderDatePunches();
        }
        return true;
    }

    bindTableEvents() {
        this.gridEl.querySelectorAll('.btn-toggle-table-group').forEach(button => {
            button.addEventListener('click', event => {
                event.stopPropagation();
                const groupKey = button.dataset.groupKey;
                if (this.collapsedTableGroups.has(groupKey)) {
                    this.collapsedTableGroups.delete(groupKey);
                } else {
                    this.collapsedTableGroups.add(groupKey);
                    button.closest('.table-group').querySelectorAll('.table-secondary-row').forEach(row => {
                        this.collapsedTableSecondaryGroups.add(row.dataset.collapseKey);
                    });
                }
                this.renderTableView();
            });
        });
        this.gridEl.querySelectorAll('.btn-toggle-table-secondary-group').forEach(button => {
            button.addEventListener('click', event => {
                event.stopPropagation();
                const collapseKey = button.dataset.collapseKey;
                if (this.collapsedTableSecondaryGroups.has(collapseKey)) this.collapsedTableSecondaryGroups.delete(collapseKey);
                else this.collapsedTableSecondaryGroups.add(collapseKey);
                this.renderTableView();
            });
        });
        this.gridEl.querySelectorAll('.table-group-add-form').forEach(form => {
            form.addEventListener('submit', async (event) => {
                event.preventDefault();
                const input = form.querySelector('input');
                const title = input.value.trim();
                if (!title) {
                    input.focus();
                    return;
                }
                const section = form.closest('.table-group');
                const bucketId = section.dataset.bucketId
                    || (section.dataset.groupKey.startsWith('bucket:') ? section.dataset.groupKey.slice('bucket:'.length) : null);
                const group = {
                    grouping: this.tableGrouping,
                    key: section.dataset.groupKey,
                    dropDate: section.dataset.dropDate || null,
                    bucket: bucketId ? { id: bucketId } : null,
                    tag: section.dataset.tagId ? { id: section.dataset.tagId } : null
                };
                input.disabled = true;
                try {
                    if (await this.openTableTaskEditor(title, [group])) input.value = '';
                } catch (error) {
                    console.error('Failed to add task from table group:', error);
                    window.alert('Could not open the task editor. Please try again.');
                } finally {
                    input.disabled = false;
                }
            });
        });
        this.gridEl.querySelectorAll('.table-secondary-add-form').forEach(form => {
            form.addEventListener('submit', async event => {
                event.preventDefault();
                const input = form.querySelector('input');
                const title = input.value.trim();
                if (!title) {
                    input.focus();
                    return;
                }
                const secondaryRow = form.closest('.table-secondary-row');
                const section = form.closest('.table-group');
                if (!secondaryRow || !section) return;
                const primaryGroup = {
                    grouping: this.tableGrouping,
                    key: section.dataset.groupKey,
                    dropDate: section.dataset.dropDate || null,
                    bucket: section.dataset.bucketId ? { id: section.dataset.bucketId } : null,
                    tag: section.dataset.tagId ? { id: section.dataset.tagId } : null
                };
                const secondaryGroup = {
                    grouping: secondaryRow.dataset.grouping,
                    key: secondaryRow.dataset.groupKey,
                    dropDate: secondaryRow.dataset.dropDate || null,
                    bucket: secondaryRow.dataset.bucketId ? { id: secondaryRow.dataset.bucketId } : null,
                    tag: secondaryRow.dataset.tagId ? { id: secondaryRow.dataset.tagId } : null
                };
                input.disabled = true;
                try {
                    if (await this.openTableTaskEditor(title, [primaryGroup, secondaryGroup])) input.value = '';
                } catch (error) {
                    console.error('Failed to add task from table secondary group:', error);
                    window.alert('Could not open the task editor. Please try again.');
                } finally {
                    input.disabled = false;
                }
            });
        });
        this.gridEl.querySelectorAll('.btn-task-activity').forEach(button => {
            button.addEventListener('click', (event) => {
                event.stopPropagation();
                const task = this.tasks.find(item => item.id === button.dataset.taskId);
                if (task) this.openCommentPreview(task, button);
            });
        });
        this.gridEl.querySelectorAll('.btn-task-metadata').forEach(button => {
            button.addEventListener('click', event => {
                event.stopPropagation();
                const task = this.tasks.find(item => item.id === button.dataset.taskId);
                if (task) this.openTaskMetadataEditor(task, button.dataset.field);
            });
        });
        this.gridEl.querySelectorAll('.table-column-sort').forEach(button => {
            button.addEventListener('click', (event) => {
                event.stopPropagation();
                const groupKey = button.closest('.table-group').dataset.groupKey;
                const existing = this.tableGroupSorts[groupKey];
                this.tableGroupSorts[groupKey] = {
                    sortBy: button.dataset.sort,
                    direction: existing?.sortBy === button.dataset.sort && existing.direction === 'asc' ? 'desc' : 'asc'
                };
                this.renderTableView();
            });
        });
        this.gridEl.querySelectorAll('.btn-complete-task').forEach(button => {
            button.addEventListener('click', async (event) => {
                event.stopPropagation();
                await taskService.update(this.uid, this.workspaceId, this.boardId, button.dataset.taskId, {
                    completed: true,
                    completedAt: new Date().toISOString()
                });
            });
        });
        this.gridEl.querySelectorAll('.btn-star-card').forEach(button => {
            button.addEventListener('click', async (event) => {
                event.stopPropagation();
                const task = this.tasks.find(item => item.id === button.dataset.taskId);
                if (!task) return;
                try {
                    await taskService.update(this.uid, this.workspaceId, this.boardId, task.id, {
                        starred: !task.starred
                    });
                } catch (error) {
                    console.error('Failed to toggle task star:', error);
                }
            });
        });
        this.gridEl.querySelectorAll('.table-date-punch').forEach(button => {
            button.addEventListener('click', async (event) => {
                event.stopPropagation();
                const task = this.tasks.find(item => item.id === button.dataset.taskId);
                if (!task) return;
                const previousDate = task.dueDate;
                task.dueDate = calculateOffsetDate(button.dataset.offset);
                this.renderTableView();
                try {
                    await taskService.update(this.uid, this.workspaceId, this.boardId, task.id, { dueDate: task.dueDate });
                } catch (error) {
                    console.error('Failed to update due date:', error);
                    task.dueDate = previousDate;
                    this.renderTableView();
                }
            });
        });

        this.gridEl.querySelectorAll('.task-table-row').forEach(row => {
            row.addEventListener('dragstart', event => {
                row.classList.add('dragging-task');
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('application/x-task-card', row.dataset.taskId);
                let previousRow = row.previousElementSibling;
                while (previousRow && !previousRow.classList.contains('table-secondary-row')) previousRow = previousRow.previousElementSibling;
                if (previousRow?.dataset.grouping === 'tag') {
                    event.dataTransfer.setData('application/x-table-source-tag', previousRow.dataset.tagId);
                }
            });
            row.addEventListener('dragend', () => row.classList.remove('dragging-task'));
        });

        this.gridEl.querySelectorAll('.table-secondary-row').forEach(group => {
            group.addEventListener('dragover', event => {
                if (!event.dataTransfer.types.includes('application/x-task-card')) return;
                event.preventDefault();
                group.classList.add('drag-over');
            });
            group.addEventListener('dragleave', () => group.classList.remove('drag-over'));
            group.addEventListener('drop', async event => {
                const taskId = event.dataTransfer.getData('application/x-task-card');
                group.classList.remove('drag-over');
                if (!taskId) return;
                event.preventDefault();
                event.stopPropagation();
                await this.dropTaskInTableGroup(taskId, {
                    grouping: group.dataset.grouping,
                    key: group.dataset.groupKey,
                    dropDate: group.dataset.dropDate || null,
                    bucketId: group.dataset.bucketId,
                    tagId: group.dataset.tagId
                }, event, event.dataTransfer.getData('application/x-table-source-tag'));
            });
        });

        this.gridEl.querySelectorAll('.table-group').forEach(group => {
            group.addEventListener('dragover', event => {
                if (!event.dataTransfer.types.includes('application/x-task-card')) return;
                event.preventDefault();
                group.classList.add('drag-over');
            });
            group.addEventListener('dragleave', () => group.classList.remove('drag-over'));
            group.addEventListener('drop', async event => {
                const taskId = event.dataTransfer.getData('application/x-task-card');
                group.classList.remove('drag-over');
                if (!taskId) return;
                event.preventDefault();
                await this.dropTaskInTableGroup(taskId, {
                    grouping: this.tableGrouping,
                    key: group.dataset.groupKey,
                    dropDate: group.dataset.dropDate || null,
                    bucketId: group.dataset.bucketId,
                    tagId: group.dataset.tagId
                }, event);
            });
        });
    }

    async dropTaskInTableGroup(taskId, group, event, sourceTagId = '') {
        const task = this.tasks.find(item => item.id === taskId);
        if (!task) return;

        if (group.grouping === 'bucket') {
            const targetLabelId = group.bucketId;
            if (!targetLabelId || task.labels?.includes(targetLabelId)) return;
            const defaultMode = this.crossBucketDefault === 'add' ? 'add' : 'move';
            const mode = event.shiftKey ? (defaultMode === 'add' ? 'move' : 'add') : defaultMode;
            const labels = mode === 'add' ? [...new Set([...(task.labels || []), targetLabelId])] : [targetLabelId];
            await taskService.update(this.uid, this.workspaceId, this.boardId, taskId, { labels });
            return;
        }

        if (group.grouping === 'tag') {
            const targetTagId = group.tagId;
            if (!targetTagId) return;
            const tags = sourceTagId && sourceTagId !== targetTagId && !event.shiftKey
                ? (task.tags || []).filter(tagId => tagId !== sourceTagId)
                : [...(task.tags || [])];
            if (!tags.includes(targetTagId)) tags.push(targetTagId);
            if (tags.length === (task.tags || []).length && tags.every((tagId, index) => tagId === task.tags[index])) return;
            await taskService.update(this.uid, this.workspaceId, this.boardId, taskId, { tags });
            return;
        }

        if (group.grouping !== 'date' || ['overdue', 'later', 'empty'].includes(group.key)) return;
        await taskService.update(this.uid, this.workspaceId, this.boardId, taskId, { dueDate: group.dropDate || null });
    }

    async getTableGroupDueDate(group, grouping = this.tableGrouping) {
        if (grouping !== 'date') return null;
        if (group.key === 'overdue') {
            const yesterday = new Date();
            yesterday.setDate(yesterday.getDate() - 1);
            return yesterday.toISOString().split('T')[0];
        }
        if (group.key === 'later') {
            const response = window.prompt('Enter a due date for this task (YYYY-MM-DD):');
            return /^\d{4}-\d{2}-\d{2}$/.test(response?.trim()) ? response.trim() : undefined;
        }
        return group.dropDate || null;
    }

    getGalleryLabels(includeParked = false) {
        const positions = new Map((this.gallery.order || []).map((id, index) => [id, index]));
        return this.labels.filter(label => includeParked || !label.isParked).sort((a, b) =>
            (positions.get(a.id) ?? positions.size) - (positions.get(b.id) ?? positions.size)
        );
    }

    setSearchQuery(query) {
        if (this.searchQuery !== query) this.gallerySearchCollapsed.clear();
        this.searchQuery = query;
    }

    setGalleryBucketsCollapsed(labelIds, collapsed) {
        if (this.searchQuery) {
            labelIds.forEach(id => this.gallerySearchCollapsed.set(id, collapsed));
            this.render();
            return;
        }
        this.saveGalleryChanges(labelIds.map(id => [['collapsed', id], collapsed]));
    }

    taskIsInBucket(task, label) {
        return task.labels?.includes(label.id) || (label.isSystem && !task.labels?.length);
    }

    async saveGalleryChanges(changes) {
        if (!changes.length) return;
        try {
            await boardService.updateGallery(this.uid, this.workspaceId, this.boardId, changes);
        } catch (error) {
            console.error('Failed to save Gallery preferences:', error);
            this.render();
            alert('Could not save the Gallery layout. Please try again.');
        }
    }

    get bucketSortModes() {
        return this.viewMode === 'gallery' ? (this.gallery.sortModes || {}) : this.bucketSortMode;
    }

    sortBucketTasks(tasks, labelId) {
        const sortMode = this.bucketSortModes[labelId] || 'manual';
        if (sortMode === 'name') {
            return tasks.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
        }
        if (sortMode === 'date') {
            return tasks.sort((a, b) => Number(b.starred === true) - Number(a.starred === true) ||
                (a.dueDate || '\uffff').localeCompare(b.dueDate || '\uffff'));
        }
        return tasks.sort((a, b) => (a.order?.[labelId] || 0) - (b.order?.[labelId] || 0));
    }

    render() {
        if (!this.gridEl) return;
        const isGallery = this.viewMode === 'gallery';
        if (isGallery && this.galleryDrag) {
            this.galleryRenderPending = true;
            return;
        }
        this.gridEl.classList.toggle('gallery-view', isGallery);
        if (this.viewMode !== 'buckets') this.bucketDragListeners?.abort();
        if (this.viewMode === 'table') {
            this.updateSortAllUI();
            this.renderTableView();
            return;
        }
        this.gridEl.classList.remove('table-view');
        this.syncTableControls();
        this.updateSortAllUI();

        const galleryScroll = isGallery ? this.gridEl.scrollTop : 0;
        const taskListScroll = isGallery ? new Map(
            Array.from(this.gridEl.querySelectorAll('.gallery-tile .bucket-cards'), list => [list.dataset.labelId, list.scrollTop])
        ) : null;
        const focusedToggle = isGallery && document.activeElement?.closest('.gallery-toggle, .gallery-drag-handle');
        // Reset zoom on mobile so cards render at full size
        if (window.matchMedia('(max-width: 768px)').matches) {
            this.gridEl.style.zoom = '';
        }
        this.gridEl.innerHTML = '';

        let visibleLabels, parkedLabels;

        const sortParked = (arr) => arr.sort((a, b) => {
            if (a.name === 'No Label') return 1;
            if (b.name === 'No Label') return -1;
            return a.name.localeCompare(b.name);
        });

        // Combine extra search-scope tasks when checkboxes are checked
        const allSearchableTasks = [...this.tasks];
        if (this.searchQuery && this.searchIncludeCompleted) {
            allSearchableTasks.push(...this.searchCompletedTasks);
        }
        if (this.searchQuery && this.searchIncludeArchived) {
            allSearchableTasks.push(...this.searchArchivedTasks);
        }

        if (isGallery) {
            visibleLabels = this.getGalleryLabels();
            parkedLabels = sortParked(this.labels.filter(label => label.isParked));
        } else if (this.starFilter || this.searchQuery || this.tagFilter || this.classFilter) {
            // When star filter or search is active, dynamically show/hide buckets
            // based on whether they contain matching tasks
            const nowStr = new Date().toISOString().split('T')[0];
            let weekOutStr;
            if (this.thisWeekFilter) {
                const today = new Date();
                today.setHours(0, 0, 0, 0);
                const weekOut = new Date(today);
                weekOut.setDate(weekOut.getDate() + 4);
                weekOutStr = weekOut.toISOString().split('T')[0];
            }
            const labelsWithMatchingTasks = new Set();
            allSearchableTasks.forEach(t => {
                // A parked task must not keep a bucket visible while it is in
                // the tray. It becomes visible again as soon as it is restored.
                if (t.parked === true) return;
                if (!t.labels) return;
                const isPastDue = this.pastDueFilter && t.dueDate && t.dueDate.split('T')[0] < nowStr;
                const matchesStar = !this.starFilter || t.starred === true || isPastDue;
                const matchesSearch = !this.searchQuery || this.filterTaskByQuery(t, this.searchQuery) || isPastDue;
                const matchesWeek = !this.thisWeekFilter || !t.dueDate || t.dueDate.split('T')[0] <= weekOutStr || isPastDue;
                const matchesTag = !this.tagFilter || (t.tags || []).includes(this.tagFilter);
                const matchesClass = !this.classFilter || (this.classFilter === '__none__' ? !t.classId : t.classId === this.classFilter);
                if (matchesStar && matchesSearch && matchesWeek && matchesTag && matchesClass) {
                    t.labels.forEach(lid => labelsWithMatchingTasks.add(lid));
                }
            });

            visibleLabels = this.labels.filter(label => !label.isParked && labelsWithMatchingTasks.has(label.id));
            parkedLabels = sortParked(this.labels.filter(label => label.isParked || !labelsWithMatchingTasks.has(label.id)));
        } else {
            visibleLabels = this.labels.filter(label => !label.isParked);
            parkedLabels = sortParked(this.labels.filter(label => label.isParked));
        }

        // Update Parked Labels header UI
        this.renderParkedLabels(parkedLabels);

        // Update Parked Tasks tray
        this.renderParkedTasksTray();

        // Empty state: no labels at all — show CTA
        if (visibleLabels.length === 0 && parkedLabels.length === 0) {
            const emptyState = document.createElement('div');
            if (isGallery) {
                emptyState.className = 'gallery-empty-state';
                const switchAll = document.getElementById('table-groups-collapsed');
                if (switchAll) switchAll.disabled = true;
            }
            emptyState.style.cssText = 'display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px; padding: 60px 20px; text-align: center; width: 100%;';
            emptyState.innerHTML = `
                <span class="material-symbols-outlined" style="font-size: 48px; color: var(--text-muted); opacity: 0.5;">label</span>
                <div style="font-size: 1rem; font-weight: 600; color: var(--text-secondary);">No labels yet</div>
                <div style="font-size: 0.85rem; color: var(--text-muted); max-width: 280px;">Labels act as columns for your tasks. Create your first one to get started.</div>
                <button class="btn btn-primary" id="btn-empty-create-label" style="padding: 10px 24px; display: flex; align-items: center; gap: 8px;">
                    <span class="material-symbols-outlined" style="font-size: 18px;">add</span>
                    Create Your First Label
                </button>
            `;
            this.gridEl.appendChild(emptyState);

            // Wire up the CTA button to trigger the existing add-label popover
            const ctaBtn = document.getElementById('btn-empty-create-label');
            if (ctaBtn) {
                ctaBtn.addEventListener('click', () => {
                    const btnShowAddTop = document.getElementById('btn-show-add-label-top');
                    if (btnShowAddTop) btnShowAddTop.click();
                });
            }
            return;
        }

        const galleryMatches = isGallery ? this.getTableTasks() : null;
        const filtered = this.hasActiveTaskFilters();
        // Render each label as a bucket
        visibleLabels.forEach((label) => {
            if (isGallery) {
                const tasks = galleryMatches.filter(task => this.taskIsInBucket(task, label));
                const collapsed = this.searchQuery
                    ? (this.gallerySearchCollapsed.get(label.id) ?? !tasks.length)
                    : (this.gallery.collapsed?.[label.id] ?? (!tasks.length && (filtered || this.collapseEmpty)));
                this.renderBucket(label, tasks, collapsed);
                return;
            }
            // Parked tasks are intentionally absent from bucket cards. Their
            // only active representation is the Parked tray, where Restore
            // returns them to every bucket assigned by their labels.
            let bucketTasks = allSearchableTasks.filter(t =>
                t.parked !== true && t.labels && t.labels.includes(label.id)
            );

            // Apply Date Filter if active
            if (this.currentFilterDate) {
                bucketTasks = bucketTasks.filter(t => {
                    if (!t.dueDate) return false;
                    const taskDate = t.dueDate.split('T')[0];
                    if (this.currentFilterDateEnd) {
                        // Range filter
                        return taskDate >= this.currentFilterDate && taskDate <= this.currentFilterDateEnd;
                    }
                    return taskDate === this.currentFilterDate;
                });
            }

            // Compute today string once for date-based filters
            const todayStr = new Date().toISOString().split('T')[0];

            // Apply "This Week" filter if active
            if (this.thisWeekFilter) {
                const today = new Date();
                today.setHours(0, 0, 0, 0);
                const weekOut = new Date(today);
                weekOut.setDate(weekOut.getDate() + 4);
                const weekOutStr = weekOut.toISOString().split('T')[0];
                bucketTasks = bucketTasks.filter(t => {
                    // Past due tasks always pass when pastDueFilter is on
                    if (this.pastDueFilter && t.dueDate && t.dueDate.split('T')[0] < todayStr) return true;
                    if (!t.dueDate) return true;
                    const taskDate = t.dueDate.split('T')[0];
                    return taskDate <= weekOutStr;
                });
            }

            // Apply Star Filter if active
            if (this.starFilter) {
                bucketTasks = bucketTasks.filter(t => {
                    if (this.pastDueFilter && t.dueDate && t.dueDate.split('T')[0] < todayStr) return true;
                    return t.starred === true;
                });
            }

            // Apply Search Query if active
            if (this.searchQuery) {
                bucketTasks = bucketTasks.filter(t => {
                    if (this.pastDueFilter && t.dueDate && t.dueDate.split('T')[0] < todayStr) return true;
                    return this.filterTaskByQuery(t, this.searchQuery);
                });
            }

            if (this.tagFilter) bucketTasks = bucketTasks.filter(t => (t.tags || []).includes(this.tagFilter));
            if (this.classFilter) bucketTasks = bucketTasks.filter(t => this.classFilter === '__none__' ? !t.classId : t.classId === this.classFilter);

            // When filtering is active, skip buckets that end up empty
            if (filtered && bucketTasks.length === 0) {
                return;
            }
            this.renderBucket(label, bucketTasks);
        });

        this.bindEventsAfterRender();
        if (isGallery) {
            this.gridEl.scrollTop = galleryScroll;
            const groupsSwitch = document.getElementById('table-groups-collapsed');
            const tiles = [...this.gridEl.querySelectorAll('.bucket')];
            this.gridEl.querySelectorAll('.gallery-tile .bucket-cards').forEach(list => {
                list.scrollTop = taskListScroll.get(list.dataset.labelId) || 0;
            });
            if (groupsSwitch) {
                groupsSwitch.disabled = !tiles.length;
                groupsSwitch.checked = !!tiles.length && tiles.every(tile => tile.classList.contains('gallery-collapsed'));
            }
            if (focusedToggle) {
                const tile = tiles.find(tile => tile.dataset.labelId === focusedToggle.dataset.labelId);
                tile?.querySelector(focusedToggle.matches('.gallery-toggle') ? '.gallery-toggle' : '.gallery-drag-handle')?.focus({ preventScroll: true });
            }
        }
    }

    renderBucket(label, bucketTasks, collapsed = false) {
        const isGallery = this.viewMode === 'gallery';
        const sortMode = this.bucketSortModes[label.id] || 'manual';
        this.sortBucketTasks(bucketTasks, label.id);
        const bucketEl = document.createElement('div');
        bucketEl.className = `bucket ${isGallery ? 'gallery-tile' : 'animate-slide-up'}`;
        bucketEl.classList.toggle('bucket-empty', bucketTasks.length === 0);
        bucketEl.classList.toggle('gallery-collapsed', collapsed);
        bucketEl.style.borderTop = `4px solid ${label.color}`;
        if (isGallery) bucketEl.style.setProperty('--gallery-bucket-color', label.color || 'var(--accent)');
        bucketEl.draggable = !isGallery;
        bucketEl.setAttribute('data-label-id', label.id);

        // Header
        const isSystemLabel = label.isSystem === true;
        const sortButtons = `
            <button type="button" class="btn-icon btn-sm btn-sort-bucket ${sortMode === 'name' ? 'sort-active' : ''}" data-label-id="${label.id}" data-sort="name" data-tooltip="Sort by Name" aria-label="Sort by name">
                <span class="material-symbols-outlined" style="font-size: 16px;">sort_by_alpha</span>
            </button>
            <button type="button" class="btn-icon btn-sm btn-sort-bucket ${sortMode === 'date' ? 'sort-active' : ''}" data-label-id="${label.id}" data-sort="date" data-tooltip="Sort by Date" aria-label="Sort by date">
                <span class="material-symbols-outlined" style="font-size: 16px;">calendar_month</span>
            </button>
        `;
        const parkButton = `
            <button type="button" class="btn-icon btn-sm btn-park-bucket" data-label-id="${label.id}" data-tooltip="Park / Hide Label" aria-label="Park or hide label">
                <span class="material-symbols-outlined" style="font-size: 16px;">visibility_off</span>
            </button>
        `;
        const headerHtml = `
            <div class="bucket-header">
                ${isGallery ? `
                    <button type="button" class="btn-icon gallery-drag-handle" draggable="true" data-label-id="${label.id}"
                        title="Drag to reorder, or use the arrow keys" aria-label="Reorder ${this.escapeHtml(label.name)} using the arrow keys">
                        <span class="material-symbols-outlined">drag_indicator</span>
                    </button>
                    <button type="button" class="btn-icon gallery-toggle" data-label-id="${label.id}" aria-expanded="${!collapsed}"
                        aria-controls="gallery-bucket-${label.id}" aria-label="${collapsed ? 'Expand' : 'Collapse'} ${this.escapeHtml(label.name)}">
                        <span class="material-symbols-outlined">${collapsed ? 'chevron_right' : 'expand_more'}</span>
                    </button>
                ` : ''}
                <h4>
                    <span class="label-dot" style="background-color: ${label.color};"></span>
                    <span class="label-name-text">${this.escapeHtml(label.name)}</span>
                </h4>
                <div class="bucket-header-actions">
                    ${isGallery ? '' : parkButton}
                    <span class="task-count">${bucketTasks.length}</span>
                    ${isGallery ? '' : sortButtons}
                    <div class="label-menu-wrapper" style="position: relative;">
                        <button class="btn-icon btn-sm btn-label-menu" data-label-id="${label.id}" ${isGallery ? 'title="Bucket options"' : 'data-tooltip="More options"'}>
                            <span class="material-symbols-outlined">more_horiz</span>
                        </button>
                        <div class="label-options-menu" data-menu-for="${label.id}" style="display: none;">
                            ${isGallery ? `
                            <button type="button" class="label-menu-item gallery-step" data-step="-1">Move bucket earlier</button>
                            <button type="button" class="label-menu-item gallery-step" data-step="1">Move bucket later</button>
                            <button type="button" class="label-menu-item btn-sort-bucket" data-label-id="${label.id}" data-sort="name">Sort tasks by name</button>
                            <button type="button" class="label-menu-item btn-sort-bucket" data-label-id="${label.id}" data-sort="date">Sort tasks by date</button>
                            <button type="button" class="label-menu-item btn-sort-bucket" data-label-id="${label.id}" data-sort="manual">Manual task order</button>
                            <button type="button" class="label-menu-item btn-park-bucket" data-label-id="${label.id}">Park label</button>
                            <div class="label-menu-divider"></div>
                            ` : ''}
                            <button class="label-menu-item" data-action="rename" data-label-id="${label.id}">
                                <span class="material-symbols-outlined">edit</span>
                                Rename
                            </button>
                            <button class="label-menu-item" data-action="color" data-label-id="${label.id}">
                                <span class="material-symbols-outlined">palette</span>
                                Change Color
                                <input type="color" class="label-color-input" value="${label.color}" data-label-id="${label.id}" style="position:absolute; opacity:0; width:0; height:0; pointer-events:none;" />
                            </button>
                            ${isSystemLabel ? '' : `
                            <div class="label-menu-divider"></div>
                            <button class="label-menu-item label-menu-item-danger" data-action="delete" data-label-id="${label.id}">
                                <span class="material-symbols-outlined">delete</span>
                                Delete Label
                            </button>
                            `}
                    </div>
                </div>
            </div>
        </div>
        `;

        // Cards container (Always render this so empty buckets have a drop zone)
        let cardsHtml = '<div class="bucket-cards" data-label-id="' + label.id + '">';
        bucketTasks.forEach(task => {
            const dueDateStr = task.dueDate ? this.formatDate(task.dueDate) : 'No date';
            const isStarred = task.starred === true;
            const isCompleted = task.completed === true || (isGallery && this.searchCompletedTasks.some(item => item.id === task.id));
            const isInactive = isCompleted || task.archived === true || (isGallery && this.searchArchivedTasks.some(item => item.id === task.id));
            const isParked = task.parked === true;
            const inactiveLabel = isCompleted ? 'Completed' : (isInactive ? 'Archived' : '');
            cardsHtml += `
                <div class="task-card ${isStarred ? 'task-starred' : ''} ${isInactive ? 'task-inactive' : ''} ${isParked ? 'task-parked' : ''}" data-task-id="${task.id}" draggable="${!isInactive}">
                    <div class="task-card-title-row">
                        <div class="task-card-title" style="${isInactive ? 'text-decoration: line-through; opacity: 0.6;' : ''}">${this.escapeHtml(task.title)}${isInactive ? ` <span style="font-size: 0.7rem; font-weight: 400; color: var(--text-muted);">(${inactiveLabel})</span>` : ''}</div>
                        <div class="task-card-actions">
                            <button class="btn-icon btn-star-card ${isStarred ? 'starred' : ''}" data-task-id="${task.id}" data-tooltip="${isStarred ? 'Unstar' : 'Star'}" style="padding: 0;">
                                <span class="material-symbols-outlined" style="font-size: 16px;">star</span>
                            </button>
                            ${isInactive ? '' : `<button class="btn-icon btn-park-card ${isParked ? 'parked-active' : ''}" data-task-id="${task.id}" data-tooltip="${isParked ? 'Remove from Tray' : 'Park Task'}" style="padding: 0;">
                                <span class="material-symbols-outlined" style="font-size: 14px;">dock_to_bottom</span>
                            </button>`}
                            ${isInactive ? '' : `<button class="btn-icon btn-complete-task" data-task-id="${task.id}" data-tooltip="Complete Task" style="padding: 0;">
                                <span class="material-symbols-outlined" style="font-size: 16px;">check_circle</span>
                            </button>`}
                        </div>
                    </div>
                    <div class="task-card-meta">
                        ${task.dueDate ? `
                        <div class="task-card-date-badge">
                            <span class="material-symbols-outlined task-meta-icon">calendar_today</span>
                            <span>${dueDateStr}</span>
                        </div>
                        ` : `
                        <div style="display: inline-flex; align-items: center; gap: 4px; color: var(--text-muted);">
                            <span class="material-symbols-outlined task-meta-icon">calendar_today</span>
                            <span>${dueDateStr}</span>
                        </div>
                        `}
                        ${isGallery && task.attachments?.length ? '<span class="material-symbols-outlined task-meta-icon" title="Has attachments" aria-label="Has attachments">attach_file</span>' : ''}
                        <div class="date-punches dashboard-punches">
                            ${DASHBOARD_PUNCH_OFFSETS.map(offset => `
                                <button class="btn-date-punch dashboard-punch" data-task-id="${task.id}" data-offset="${offset}" title="Add ${offset}">
                                    ${offset}
                                </button>
                            `).join('')}
                        </div>
                    </div>
                </div>
            `;
        });
        cardsHtml += '</div>';

        // Quick Add Task inline
        const quickAddHtml = `
            <div class="quick-add-task" style="padding: 10px; display: flex; gap: 8px;">
                <input type="text" class="form-input form-input-sm quick-add-input" data-label-id="${label.id}" placeholder="Type task & press Enter..." />
            </div>
        `;

        bucketEl.innerHTML = headerHtml + (isGallery
            ? `<div class="gallery-tile-body" id="gallery-bucket-${label.id}" ${collapsed ? 'hidden' : ''}>${cardsHtml}${quickAddHtml}</div>`
            : cardsHtml + quickAddHtml);
        this.gridEl.appendChild(bucketEl);
    }

    bindEventsAfterRender() {
        // Quick Add Task (Enter key)
        const inputs = this.gridEl.querySelectorAll('.quick-add-input');
        inputs.forEach(input => {
            input.addEventListener('keypress', async (e) => {
                if (e.key === 'Enter' && input.value.trim() !== '') {
                    const title = input.value.trim();
                    const labelId = input.getAttribute('data-label-id');
                    input.value = ''; // clear immediately
                    input.disabled = true;
                    try {
                        const newTask = await taskService.create(this.uid, this.workspaceId, this.boardId, title, labelId);
                        if (newTask && newTask.id) {
                            // Use calendar's selected date if active, otherwise default to tomorrow (1d)
                            const dueDate = (this.calendar && this.calendar.selectedDate)
                                ? this.calendar.selectedDate
                                : calculateOffsetDate('1d');
                            await taskService.update(this.uid, this.workspaceId, this.boardId, newTask.id, { dueDate, classId: this.classFilter === '__none__' ? null : this.classFilter });
                            // Auto-open the new task so user can fill in details
                            if (window.currentTaskModal) {
                                window.currentTaskModal.open(newTask.id);
                            }
                        }
                    } catch (err) {
                        console.error('Failed to create task:', err);
                        alert('Could not create task. Check console.');
                    } finally {
                        input.disabled = false;
                    }
                }
            });
        });

        // Complete Task
        const completeBtns = this.gridEl.querySelectorAll('.btn-complete-task');
        completeBtns.forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const taskId = btn.getAttribute('data-task-id');
                try {
                    await taskService.update(this.uid, this.workspaceId, this.boardId, taskId, {
                        completed: true,
                        completedAt: new Date().toISOString() // Or serverTimestamp if importing it
                    });
                } catch (err) {
                    console.error(err);
                }
            });
        });

        // Star Toggle on Task Cards
        const starBtns = this.gridEl.querySelectorAll('.btn-star-card');
        starBtns.forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const taskId = btn.getAttribute('data-task-id');
                const task = this.tasks.find(t => t.id === taskId);
                if (!task) return;
                const newStarred = !task.starred;
                try {
                    await taskService.update(this.uid, this.workspaceId, this.boardId, taskId, {
                        starred: newStarred
                    });
                } catch (err) {
                    console.error('Failed to toggle star:', err);
                }
            });
        });

        // Park Task on Card (toggle)
        const parkBtns = this.gridEl.querySelectorAll('.btn-park-card');
        parkBtns.forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const taskId = btn.getAttribute('data-task-id');
                const task = this.tasks.find(t => t.id === taskId);
                if (!task) return;
                const newParked = !task.parked;
                try {
                    await taskService.update(this.uid, this.workspaceId, this.boardId, taskId, {
                        parked: newParked,
                        parkedOrder: newParked ? Date.now() : 0
                    });
                } catch (err) {
                    console.error('Failed to toggle park:', err);
                }
            });
        });

        // Open Task Modal on Card Click
        const taskCards = this.gridEl.querySelectorAll('.task-card');
        taskCards.forEach(card => {
            card.addEventListener('click', () => {
                const taskId = card.getAttribute('data-task-id');
                if (window.currentTaskModal) {
                    window.currentTaskModal.open(taskId);
                }
            });
        });

        // ── Label Options Menu ──
        // Toggle dropdown
        const menuBtns = this.gridEl.querySelectorAll('.btn-label-menu');
        menuBtns.forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const labelId = btn.getAttribute('data-label-id');
                // Close all other menus first
                this.gridEl.querySelectorAll('.label-options-menu').forEach(m => {
                    if (m.getAttribute('data-menu-for') !== labelId) m.style.display = 'none';
                });
                const menu = this.gridEl.querySelector(`.label-options-menu[data-menu-for="${labelId}"]`);
                menu.style.display = menu.style.display === 'none' ? 'flex' : 'none';
            });
        });

        // Rename action
        this.gridEl.querySelectorAll('.label-menu-item[data-action="rename"]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const labelId = btn.getAttribute('data-label-id');
                const bucket = this.gridEl.querySelector(`.bucket[data-label-id="${labelId}"]`);
                const nameSpan = bucket.querySelector('.label-name-text');
                const menu = this.gridEl.querySelector(`.label-options-menu[data-menu-for="${labelId}"]`);
                menu.style.display = 'none';

                // Replace name text with an input
                const currentName = nameSpan.textContent;
                const input = document.createElement('input');
                input.type = 'text';
                input.value = currentName;
                input.className = 'label-rename-input';
                nameSpan.replaceWith(input);
                input.focus();
                input.select();

                const saveRename = async () => {
                    const newName = input.value.trim();
                    if (newName && newName !== currentName) {
                        try {
                            await labelService.update(this.uid, this.workspaceId, labelId, { name: newName });
                        } catch (err) {
                            console.error('Failed to rename label:', err);
                        }
                    }
                    // Snapshot listener will re-render, restoring the span
                };

                input.addEventListener('keydown', (ev) => {
                    if (ev.key === 'Enter') { input.blur(); }
                    if (ev.key === 'Escape') { input.value = currentName; input.blur(); }
                });
                input.addEventListener('blur', saveRename);
            });
        });

        // Change Color action
        this.gridEl.querySelectorAll('.label-menu-item[data-action="color"]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const labelId = btn.getAttribute('data-label-id');
                const colorInput = btn.querySelector('.label-color-input');
                const menu = this.gridEl.querySelector(`.label-options-menu[data-menu-for="${labelId}"]`);
                menu.style.display = 'none';

                // Make the hidden color input clickable and open it
                colorInput.style.pointerEvents = 'auto';
                colorInput.click();

                colorInput.addEventListener('change', async (ev) => {
                    const newColor = ev.target.value;
                    try {
                        await labelService.update(this.uid, this.workspaceId, labelId, { color: newColor });
                    } catch (err) {
                        console.error('Failed to change color:', err);
                    }
                }, { once: true });
            });
        });

        // Delete Label action
        this.gridEl.querySelectorAll('.label-menu-item[data-action="delete"]').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const labelId = btn.getAttribute('data-label-id');
                const label = this.labels.find(l => l.id === labelId);
                const menu = this.gridEl.querySelector(`.label-options-menu[data-menu-for="${labelId}"]`);
                menu.style.display = 'none';

                const labelName = label ? label.name : 'this label';
                if (!confirm(`Delete "${labelName}" ?\n\nAll tasks in this label will be moved to "No Label".`)) return;

                try {
                    // Ensure the system "No Label" bucket exists
                    const noLabelId = await labelService.ensureNoLabelExists(this.uid, this.workspaceId);
                    // Migrate all tasks from deleted label to "No Label"
                    await taskService.migrateTasksToLabel(this.uid, this.workspaceId, this.boardId, labelId, noLabelId);
                    // Delete the label itself
                    await labelService.delete(this.uid, this.workspaceId, labelId);
                } catch (err) {
                    console.error('Failed to delete label:', err);
                    alert('Failed to delete label. Check console.');
                }
            });
        });

        // ── Sort Buttons in Bucket Headers ──
        const sortBtns = this.gridEl.querySelectorAll('.btn-sort-bucket');
        sortBtns.forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const labelId = btn.getAttribute('data-label-id');
                const sortType = btn.getAttribute('data-sort');

                if (this.viewMode === 'gallery') {
                    btn.closest('.label-options-menu').style.display = 'none';
                    this.saveGalleryChanges([[['sortModes', labelId], sortType]]);
                    return;
                }
                this.bucketSortMode[labelId] = sortType;

                // Save to localStorage
                localStorage.setItem(`bucketSortMode_${this.boardId}`, JSON.stringify(this.bucketSortMode));

                // Re-render to show new sort and update active icons
                this.render();
            });
        });

        if (this.viewMode === 'buckets') this.bindBucketDragEvents();

        // Date Punches (optimistic update)
        const datePunches = this.gridEl.querySelectorAll('.dashboard-punch');
        datePunches.forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const taskId = btn.getAttribute('data-task-id');
                const offset = btn.getAttribute('data-offset');
                const newDate = calculateOffsetDate(offset);

                const task = this.tasks.find(t => t.id === taskId);
                if (!task) return;

                const prevDate = task.dueDate;
                task.dueDate = newDate;
                this.render();

                try {
                    await taskService.update(this.uid, this.workspaceId, this.boardId, taskId, { dueDate: newDate });
                } catch (err) {
                    console.error('Failed to update due date', err);
                    task.dueDate = prevDate;
                    this.render();
                }
            });
        });
    }

    bindBucketDragEvents() {
        this.bucketDragListeners?.abort();
        this.bucketDragListeners = new AbortController();
        const signal = this.bucketDragListeners.signal;

        // ── Drag and Drop ordering for Tasks within Buckets ──
        let taskDragThrottle = null;

        const allTaskCards = this.gridEl.querySelectorAll('.task-card');
        allTaskCards.forEach(card => {
            card.addEventListener('dragstart', (e) => {
                e.stopPropagation(); // prevent bucket dragging
                requestAnimationFrame(() => {
                    card.classList.add('dragging-task');
                });
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('application/x-task-card', card.getAttribute('data-task-id'));

                // Save source bucket so we know if we dropped across buckets
                this.draggedTaskSourceLabelId = card.closest('.bucket').getAttribute('data-label-id');
            });

            card.addEventListener('dragend', async (e) => {
                e.stopPropagation();
                card.classList.remove('dragging-task');
                taskDragThrottle = null;
                // Clean up any calendar drop-target highlight that wasn't cleared by a drop
                document.querySelectorAll('.calendar-drop-target').forEach(el => el.classList.remove('calendar-drop-target'));
                const calSec = document.querySelector('.nav-calendar');
                if (calSec) calSec.classList.remove('calendar-drag-active');
                const tip = document.getElementById('calendar-drag-tooltip');
                if (tip) tip.style.display = 'none';

                // After drop, find the bucket we are in and save the new order
                const bucketEl = card.closest('.bucket');
                if (!bucketEl) return;
                const targetLabelId = bucketEl.getAttribute('data-label-id');
                const tId = card.getAttribute('data-task-id');
                const cardElements = Array.from(bucketEl.querySelectorAll('.task-card'));

                // If cross-bucket drop, prompt the user instead of autosaving
                if (this.draggedTaskSourceLabelId && targetLabelId !== this.draggedTaskSourceLabelId) {
                    const modal = document.getElementById('move-add-modal');
                    if (modal) {
                        modal.classList.add('active');
                        this.pendingMoveAdd = {
                            taskId: tId,
                            sourceLabelId: this.draggedTaskSourceLabelId,
                            targetLabelId: targetLabelId,
                            targetCardElements: cardElements.map(c => c.getAttribute('data-task-id')) // Just store IDs for order
                        };
                    }
                    this.draggedTaskSourceLabelId = null;
                    return; // Stop here, wait for user input from modal
                }

                // Normal within-bucket drop update
                this.draggedTaskSourceLabelId = null;

                // Override sort mode to manual
                this.bucketSortMode[targetLabelId] = 'manual';

                // Save to localStorage
                localStorage.setItem(`bucketSortMode_${this.boardId}`, JSON.stringify(this.bucketSortMode));

                // We want to update Firestore for every task in this bucket with its new index
                // We'll do them sequentially so we don't spam writes, or just fire them.
                const updates = cardElements.map((c, index) => {
                    const tId = c.getAttribute('data-task-id');
                    const t = this.tasks.find(tItem => tItem.id === tId);
                    if (t) {
                        const newOrder = { ...t.order };
                        newOrder[targetLabelId] = index;
                        t.order = newOrder; // optimistic update
                        return taskService.update(this.uid, this.workspaceId, this.boardId, tId, { order: newOrder });
                    }
                    return Promise.resolve();
                });

                try {
                    await Promise.all(updates);
                } catch (err) {
                    console.error('Failed to sort tasks:', err);
                }

                // Re-render to refresh bucket header icons
                this.render();
            });
        });

        const dropTargets = this.gridEl.querySelectorAll('.bucket');
        dropTargets.forEach(bucket => {
            bucket.addEventListener('dragover', (e) => {
                // Determine if we are dragging a task
                const draggingTask = this.gridEl.querySelector('.dragging-task');
                if (!draggingTask) return; // Might be a bucket drag

                e.preventDefault();
                e.stopPropagation();

                const container = bucket.querySelector('.bucket-cards');
                if (!container) return;

                if (taskDragThrottle) return;
                taskDragThrottle = setTimeout(() => { taskDragThrottle = null; }, 50);

                // Find where to drop
                const afterElement = this.getDragAfterElement(container, e.clientY);
                if (afterElement == null) {
                    container.appendChild(draggingTask);
                } else {
                    container.insertBefore(draggingTask, afterElement);
                }
            });

            bucket.addEventListener('drop', (e) => {
                const draggingTask = this.gridEl.querySelector('.dragging-task');
                if (!draggingTask) return;
                e.preventDefault();
                e.stopPropagation();
            });
        });

        // ── Drag and Drop ordering for Buckets ──
        let dragThrottleTimer = null;
        let lastSwapTarget = null;

        const buckets = this.gridEl.querySelectorAll('.bucket');
        buckets.forEach(bucket => {
            bucket.addEventListener('dragstart', (e) => {
                // Small delay so the browser can capture the drag image first
                requestAnimationFrame(() => {
                    bucket.classList.add('dragging');
                });
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', bucket.getAttribute('data-label-id'));
                lastSwapTarget = null;
            });

            bucket.addEventListener('dragend', async () => {
                bucket.classList.remove('dragging');
                lastSwapTarget = null;
                dragThrottleTimer = null;

                // Persist the new order on dragend (more reliable than drop)
                const currentBuckets = Array.from(this.gridEl.querySelectorAll('.bucket'));
                const newOrderIds = currentBuckets
                    .map(b => b.getAttribute('data-label-id'))
                    .filter(id => id);

                if (newOrderIds.length > 0) {
                    try {
                        await labelService.updateOrders(this.uid, this.workspaceId, newOrderIds);
                    } catch (err) {
                        console.error("Failed to update label order", err);
                    }
                }
            });
        });

        this.gridEl.addEventListener('dragover', (e) => {
            if (this.viewMode !== 'buckets') return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';

            // Throttle: only process a swap every 80ms to prevent flickering
            if (dragThrottleTimer) return;
            dragThrottleTimer = setTimeout(() => { dragThrottleTimer = null; }, 80);

            const draggingBucket = this.gridEl.querySelector('.dragging');
            if (!draggingBucket) return;

            // Find the bucket the cursor is hovering over
            const targetBucket = e.target.closest('.bucket:not(.dragging)');
            const addBucket = this.gridEl.querySelector('.bucket-add');

            // Skip if we already swapped with this exact target (prevents rapid back-and-forth)
            if (!targetBucket || targetBucket === addBucket || targetBucket === lastSwapTarget) return;

            const gridChildren = Array.from(this.gridEl.children);
            const draggedIndex = gridChildren.indexOf(draggingBucket);
            const targetIndex = gridChildren.indexOf(targetBucket);

            if (draggedIndex === targetIndex) return;

            // Do the swap
            lastSwapTarget = targetBucket;

            if (draggedIndex < targetIndex) {
                this.gridEl.insertBefore(draggingBucket, targetBucket.nextSibling);
            } else {
                this.gridEl.insertBefore(draggingBucket, targetBucket);
            }
        }, { signal });

        // Also allow drop on the grid itself (needed to prevent default browser behavior)
        this.gridEl.addEventListener('drop', (e) => {
            if (this.viewMode === 'buckets') e.preventDefault();
        }, { signal });
    }

    getDragAfterElement(container, y, selector = '.task-card:not(.dragging-task)') {
        const draggableElements = [...container.querySelectorAll(selector)];

        return draggableElements.reduce((closest, child) => {
            const box = child.getBoundingClientRect();
            // We want the middle of the box
            const offset = y - box.top - box.height / 2;
            if (offset < 0 && offset > closest.offset) {
                return { offset: offset, element: child };
            } else {
                return closest;
            }
        }, { offset: Number.NEGATIVE_INFINITY }).element;
    }

    reorderGalleryBucket(sourceId, targetId, after) {
        const order = this.getGalleryLabels(true).map(label => label.id);
        const sourceIndex = order.indexOf(sourceId);
        if (sourceIndex === -1 || sourceId === targetId) return;
        order.splice(sourceIndex, 1);
        const targetIndex = order.indexOf(targetId);
        if (targetIndex === -1) return;
        const insertIndex = targetIndex + Number(after);
        if (sourceIndex === insertIndex) return;
        order.splice(insertIndex, 0, sourceId);
        return this.saveGalleryChanges([[['order'], order]]);
    }

    stepGalleryBucket(tile, direction) {
        const sibling = direction < 0 ? tile.previousElementSibling : tile.nextElementSibling;
        if (!sibling?.matches('.gallery-tile')) return;
        tile.querySelector('.gallery-drag-handle').focus({ preventScroll: true });
        this.reorderGalleryBucket(tile.dataset.labelId, sibling.dataset.labelId, direction > 0);
    }

    getGalleryDrop(event) {
        const tile = event.target.closest('.gallery-tile');
        if (!tile) return null;

        const { taskId, labelId } = this.galleryDrag;
        if (taskId) {
            const collapsed = tile.classList.contains('gallery-collapsed');
            const nextCard = collapsed ? null : this.getDragAfterElement(
                tile.querySelector('.bucket-cards'), event.clientY,
                `.task-card[draggable="true"]:not([data-task-id="${CSS.escape(taskId)}"])`
            );
            return { tile, nextCard, collapsed };
        }

        if (tile.dataset.labelId === labelId) return null;
        const bounds = tile.getBoundingClientRect();
        const vertical = getComputedStyle(this.gridEl).gridTemplateColumns.split(' ').length === 1;
        const after = vertical
            ? event.clientY > bounds.top + bounds.height / 2
            : event.clientX > bounds.left + bounds.width / 2;
        return { tile, vertical, after };
    }

    clearGalleryDrop() {
        this.gridEl.querySelector('[data-gallery-insert]')?.removeAttribute('data-gallery-insert');
        this.gridEl.querySelector('.gallery-task-target')?.classList.remove('gallery-task-target');
        this.gridEl.querySelector('.gallery-task-before')?.classList.remove('gallery-task-before');
    }

    bindGalleryEvents(signal) {
        this.gridEl.addEventListener('click', event => {
            if (this.viewMode !== 'gallery') return;
            const toggle = event.target.closest('.gallery-toggle');
            if (toggle) {
                this.setGalleryBucketsCollapsed([toggle.dataset.labelId], toggle.getAttribute('aria-expanded') === 'true');
                return;
            }
            const step = event.target.closest('.gallery-step');
            if (step) {
                step.closest('.label-options-menu').style.display = 'none';
                this.stepGalleryBucket(step.closest('.gallery-tile'), Number(step.dataset.step));
            }
        }, { signal });

        this.gridEl.addEventListener('keydown', event => {
            if (!event.target.matches('.gallery-drag-handle')) return;
            const direction = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
            if (!direction) return;
            event.preventDefault();
            this.stepGalleryBucket(event.target.closest('.gallery-tile'), direction);
        }, { signal });

        this.gridEl.addEventListener('dragstart', event => {
            if (this.viewMode !== 'gallery') return;
            const handle = event.target.closest('.gallery-drag-handle');
            const card = event.target.closest('.task-card[draggable="true"]');
            if (!handle && !card) return;

            const tile = event.target.closest('.gallery-tile');
            const labelId = tile.dataset.labelId;
            const taskId = card?.dataset.taskId;
            const source = taskId ? card : tile;
            this.galleryDrag = { source, labelId, taskId };
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData(taskId ? 'application/x-task-card' : 'application/x-gallery-bucket', taskId || labelId);
            if (handle) {
                const bounds = tile.getBoundingClientRect();
                event.dataTransfer.setDragImage(tile, event.clientX - bounds.left, event.clientY - bounds.top);
            }
            requestAnimationFrame(() => {
                if (this.galleryDrag?.source === source) source.classList.add(taskId ? 'dragging-task' : 'gallery-dragging');
            });
        }, { signal });

        this.gridEl.addEventListener('dragover', event => {
            if (this.viewMode !== 'gallery' || !this.galleryDrag) return;
            this.clearGalleryDrop();
            const drop = this.getGalleryDrop(event);
            if (!drop) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
            if (this.galleryDrag.taskId) {
                drop.tile.classList.add('gallery-task-target');
                drop.nextCard?.classList.add('gallery-task-before');
            } else {
                drop.tile.dataset.galleryInsert = drop.vertical
                    ? (drop.after ? 'below' : 'above')
                    : (drop.after ? 'after' : 'before');
            }
        }, { signal });

        this.gridEl.addEventListener('dragleave', event => {
            if (this.galleryDrag && !this.gridEl.contains(event.relatedTarget)) this.clearGalleryDrop();
        }, { signal });

        this.gridEl.addEventListener('drop', event => {
            if (this.viewMode !== 'gallery' || !this.galleryDrag) return;
            const drop = this.getGalleryDrop(event);
            if (!drop) return;
            event.preventDefault();
            this.clearGalleryDrop();
            const { taskId, labelId } = this.galleryDrag;
            const targetId = drop.tile.dataset.labelId;
            if (taskId) {
                this.dropGalleryTask(taskId, labelId, targetId, drop.nextCard?.dataset.taskId, drop.collapsed, event.shiftKey);
            } else {
                this.reorderGalleryBucket(labelId, targetId, drop.after);
            }
        }, { signal });

        document.addEventListener('dragend', () => {
            if (!this.galleryDrag) return;
            this.galleryDrag.source.classList.remove('dragging-task', 'gallery-dragging');
            this.galleryDrag = null;
            this.clearGalleryDrop();
            document.querySelector('.calendar-drop-target')?.classList.remove('calendar-drop-target');
            document.querySelector('.calendar-drag-active')?.classList.remove('calendar-drag-active');
            const tooltip = document.getElementById('calendar-drag-tooltip');
            if (tooltip) tooltip.style.display = 'none';
            if (this.galleryRenderPending) {
                this.galleryRenderPending = false;
                this.render();
            }
        }, { signal });
    }

    async dropGalleryTask(taskId, sourceLabelId, targetLabelId, nextTaskId, collapsed, shiftKey) {
        const task = this.tasks.find(item => item.id === taskId);
        const source = this.labels.find(label => label.id === sourceLabelId);
        const target = this.labels.find(label => label.id === targetLabelId);
        if (!task || !source || !target || !this.taskIsInBucket(task, source)) return;

        const move = (this.crossBucketDefault !== 'add') !== shiftKey;
        const sortMode = this.bucketSortModes[targetLabelId] || 'manual';
        const manualSort = !collapsed && sortMode !== 'manual';
        const ordered = this.sortBucketTasks(this.tasks.filter(item => this.taskIsInBucket(item, target)), targetLabelId);
        const previousIndex = ordered.indexOf(task);
        if (previousIndex !== -1 && collapsed && (source === target || !move)) return;
        const others = ordered.filter(item => item.id !== taskId);
        const nextIndex = nextTaskId ? others.findIndex(item => item.id === nextTaskId) : -1;
        const index = nextIndex < 0 ? others.length : nextIndex;
        if (source === target && previousIndex === index) return;

        const rank = item => item?.order?.[targetLabelId] || 0;
        let orderUpdates = [];
        if (!(collapsed && previousIndex !== -1)) {
            const before = index === 0 ? rank(others[0]) - 100 : rank(others[index - 1]);
            const after = index === others.length ? before + 200 : rank(others[index]);
            const midpoint = (before + after) / 2;
            if (!manualSort && before < midpoint && midpoint < after) {
                orderUpdates = [[taskId, midpoint]];
            } else {
                // Existing tasks can share a rank. Rebase in display order when a midpoint is unavailable.
                others.splice(index, 0, task);
                orderUpdates = others.map((item, position) => [item, position * 100])
                    .filter(([item, order]) => rank(item) !== order)
                    .map(([item, order]) => [item.id, order]);
            }
        }
        try {
            await taskService.saveGalleryTaskDrop(this.uid, this.workspaceId, this.boardId, {
                taskId, sourceLabelId, targetLabelId, sourceIsSystem: source.isSystem === true,
                move, orderUpdates, manualSort
            });
        } catch (error) {
            console.error('Failed to drop Gallery task:', error);
            alert('Could not move the task. Please try again.');
        }
    }

    isSavedSearchActive(savedSearch) {
        return this.searchQuery.toLowerCase() === (savedSearch.query || '').toLowerCase()
            && this.searchIncludeCompleted === !!savedSearch.includeCompleted
            && this.searchIncludeArchived === !!savedSearch.includeArchived
            && this.currentFilterDate === (savedSearch.date || null)
            && this.currentFilterDateEnd === (savedSearch.dateEnd || null);
    }

    renderSavedSearches() {
        const controls = document.querySelector('.saved-search-controls');
        const trigger = document.getElementById('saved-search-trigger');
        const triggerText = document.getElementById('saved-search-trigger-text');
        const menu = document.getElementById('saved-search-menu');
        if (!controls || !trigger || !triggerText || !menu) return;

        const activeSearch = this.savedSearches.find(search => this.isSavedSearchActive(search));
        triggerText.textContent = activeSearch?.name || 'Saved searches';
        trigger.title = activeSearch ? `Saved search: ${activeSearch.name}` : 'Open saved searches';
        trigger.onclick = event => {
            event.stopPropagation();
            menu.hidden = !menu.hidden;
            trigger.setAttribute('aria-expanded', String(!menu.hidden));
        };

        menu.replaceChildren();
        if (!this.savedSearches.length) {
            const empty = document.createElement('div');
            empty.className = 'saved-search-empty';
            empty.textContent = 'No saved searches yet';
            menu.appendChild(empty);
            return;
        }

        this.savedSearches.forEach(search => {
            const row = document.createElement('div');
            row.className = `saved-search-menu-row${activeSearch?.id === search.id ? ' active' : ''}`;
            row.dataset.searchId = search.id;
            row.draggable = true;
            row.innerHTML = `<span class="material-symbols-outlined saved-search-drag" title="Drag to reorder">drag_indicator</span><button type="button" class="saved-search-menu-apply" role="menuitem">${this.escapeHtml(search.name)}</button><button type="button" class="saved-search-menu-delete" aria-label="Delete saved search ${this.escapeHtml(search.name)}" title="Delete saved search"><span class="material-symbols-outlined">close</span></button>`;
            row.querySelector('.saved-search-menu-apply').addEventListener('click', () => {
                menu.hidden = true;
                trigger.setAttribute('aria-expanded', 'false');
                this.applySavedSearch(search);
            });
            row.querySelector('.saved-search-menu-delete').addEventListener('click', async event => {
                event.stopPropagation();
                if (!window.confirm(`Delete the saved search “${search.name}”?`)) return;
                await savedSearchService.delete(this.uid, this.workspaceId, search.id);
            });
            row.addEventListener('dragstart', event => {
                row.classList.add('dragging');
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', search.id);
            });
            row.addEventListener('dragend', () => row.classList.remove('dragging'));
            row.addEventListener('dragover', event => {
                event.preventDefault();
                row.classList.add('drag-over');
            });
            row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
            row.addEventListener('drop', async event => {
                event.preventDefault();
                row.classList.remove('drag-over');
                const draggedId = event.dataTransfer.getData('text/plain');
                if (!draggedId || draggedId === search.id) return;
                const orderedIds = this.savedSearches.map(item => item.id);
                const fromIndex = orderedIds.indexOf(draggedId);
                const toIndex = orderedIds.indexOf(search.id);
                if (fromIndex < 0 || toIndex < 0) return;
                orderedIds.splice(fromIndex, 1);
                orderedIds.splice(toIndex, 0, draggedId);
                const byId = new Map(this.savedSearches.map(item => [item.id, item]));
                this.savedSearches = orderedIds.map(id => byId.get(id));
                this.renderSavedSearches();
                try {
                    await savedSearchService.updateOrders(this.uid, this.workspaceId, orderedIds);
                } catch (error) {
                    console.error('Failed to reorder saved searches:', error);
                    window.alert('Could not save the new saved-search order.');
                }
            });
            menu.appendChild(row);
        });
    }

    applySavedSearch(savedSearch) {
        if (this.viewMode !== 'gallery') {
            this.viewMode = 'table';
            this.tablePreferencesChanged = true;
            this.persistTablePreferences();
        }
        this.setSearchQuery(savedSearch.query || '');
        this.searchIncludeCompleted = !!savedSearch.includeCompleted;
        this.searchIncludeArchived = !!savedSearch.includeArchived;

        const searchInput = document.getElementById('global-search');
        const searchClearBtn = document.getElementById('btn-clear-search');
        const searchIndicator = document.getElementById('search-indicator');
        const searchIndicatorText = document.getElementById('search-indicator-text');
        const saveBtn = document.getElementById('btn-save-search');
        const chkCompleted = document.getElementById('search-include-completed');
        const chkArchived = document.getElementById('search-include-archived');

        if (searchInput) searchInput.value = this.searchQuery;
        if (searchClearBtn) searchClearBtn.style.display = this.searchQuery ? 'block' : 'none';
        if (searchIndicator) searchIndicator.style.display = this.searchQuery ? 'flex' : 'none';
        if (searchIndicatorText && this.searchQuery) searchIndicatorText.textContent = `Filtered by search: '${this.searchQuery}'`;
        if (saveBtn) saveBtn.style.display = this.searchQuery ? 'inline-flex' : 'none';

        // Dispatching change keeps the completed/archived Firestore subscriptions in sync.
        [[chkCompleted, this.searchIncludeCompleted], [chkArchived, this.searchIncludeArchived]].forEach(([checkbox, checked]) => {
            if (checkbox && checkbox.checked !== checked) {
                checkbox.checked = checked;
                checkbox.dispatchEvent(new Event('change'));
            }
        });

        if (this.calendar) {
            const isRange = !!savedSearch.dateEnd;
            this.calendar.setSelection(isRange ? null : (savedSearch.date || null), isRange ? savedSearch.date : null, savedSearch.dateEnd || null);
        } else {
            this.currentFilterDate = savedSearch.date || null;
            this.currentFilterDateEnd = savedSearch.dateEnd || null;
        }

        this.render();
        this.renderSavedSearches();
    }

    async saveCurrentSearch() {
        if (!this.searchQuery) return;

        const name = window.prompt('Name this saved search:');
        if (name === null) return;
        const trimmedName = name.trim();
        if (!trimmedName) {
            window.alert('Please enter a name for the saved search.');
            return;
        }
        if (trimmedName.length > 60) {
            window.alert('Saved search names can be up to 60 characters.');
            return;
        }
        if (this.savedSearches.some(search => search.name.toLowerCase() === trimmedName.toLowerCase())) {
            window.alert('A saved search with that name already exists in this workspace.');
            return;
        }

        await savedSearchService.create(this.uid, this.workspaceId, {
            name: trimmedName,
            query: this.searchQuery,
            includeCompleted: this.searchIncludeCompleted,
            includeArchived: this.searchIncludeArchived,
            date: this.currentFilterDate || null,
            dateEnd: this.currentFilterDateEnd || null
        });
    }

    setupEventListeners() {
        const signal = this._abortController.signal;
        const bucketsViewBtn = document.getElementById('btn-view-buckets');
        const tableViewBtn = document.getElementById('btn-view-table');
        const galleryViewBtn = document.getElementById('btn-view-gallery');
        const tableGrouping = document.getElementById('table-grouping');
        const tableSecondaryGrouping = document.getElementById('table-secondary-grouping');
        const tagFilter = document.getElementById('tag-filter');
        const classFilter = document.getElementById('class-filter');
        const tableSort = document.getElementById('table-sort');
        const tableSortScope = document.getElementById('table-sort-scope');
        const tableDirection = document.getElementById('btn-table-sort-direction');
        const groupsSwitch = document.getElementById('table-groups-collapsed');
        document.addEventListener('click', event => {
            const controls = document.querySelector('.saved-search-controls');
            const menu = document.getElementById('saved-search-menu');
            const trigger = document.getElementById('saved-search-trigger');
            if (controls && menu && !controls.contains(event.target)) {
                menu.hidden = true;
                trigger?.setAttribute('aria-expanded', 'false');
            }
        }, { signal });
        const setTableView = async (viewMode) => {
            this.tablePreferencesChanged = true;
            this.viewMode = viewMode;
            this.render();
            await this.persistTablePreferences();
        };
        bucketsViewBtn?.addEventListener('click', () => setTableView('buckets'), { signal });
        tableViewBtn?.addEventListener('click', () => setTableView('table'), { signal });
        galleryViewBtn?.addEventListener('click', () => setTableView('gallery'), { signal });
        groupsSwitch?.addEventListener('change', () => {
            if (this.viewMode === 'gallery') {
                this.setGalleryBucketsCollapsed(this.getGalleryLabels().map(label => label.id), groupsSwitch.checked);
                return;
            }
            if (this.viewMode !== 'table') return;
            if (groupsSwitch.checked) {
                this.gridEl.querySelectorAll('.table-group').forEach(group => {
                    this.collapsedTableGroups.add(group.dataset.groupKey);
                });
                this.gridEl.querySelectorAll('.table-secondary-row').forEach(row => {
                    this.collapsedTableSecondaryGroups.add(row.dataset.collapseKey);
                });
            } else {
                this.collapsedTableGroups.clear();
                this.collapsedTableSecondaryGroups.clear();
            }
            this.renderTableView();
        }, { signal });
        this.bindGalleryEvents(signal);
        document.addEventListener('click', () => {
            this.gridEl.querySelectorAll('.label-options-menu').forEach(menu => menu.style.display = 'none');
        }, { signal });
        tableGrouping?.addEventListener('change', async () => {
            this.tablePreferencesChanged = true;
            this.tableGrouping = tableGrouping.value;
            this.syncTableSecondaryGrouping(tableSecondaryGrouping);
            this.render();
            await this.persistTablePreferences();
        }, { signal });
        tableSecondaryGrouping?.addEventListener('change', async () => {
            this.tablePreferencesChanged = true;
            this.tableSecondaryGrouping = tableSecondaryGrouping.value;
            this.render();
            await this.persistTablePreferences();
        }, { signal });
        tagFilter?.addEventListener('change', () => {
            this.tagFilter = tagFilter.value;
            this.render();
        }, { signal });
        classFilter?.addEventListener('change', () => {
            this.classFilter = classFilter.value;
            this.renderClassFilterIcons();
            this.render();
        }, { signal });

        const createSettingsTag = async () => {
            const input = document.getElementById('new-settings-tag-name');
            const color = document.getElementById('new-settings-tag-color');
            const name = input?.value.trim();
            if (!name) return;
            if (this.tags.some(tag => tag.name.toLowerCase() === name.toLowerCase())) {
                window.alert('A tag with that name already exists in this workspace.');
                return;
            }
            try {
                await tagService.create(this.uid, this.workspaceId, name, color?.value || '#0ea5e9');
                input.value = '';
            } catch (error) {
                console.error('Failed to create tag:', error);
                window.alert('Could not create the tag. Please try again.');
            }
        };
        document.getElementById('btn-create-settings-tag')?.addEventListener('click', createSettingsTag, { signal });
        document.getElementById('new-settings-tag-name')?.addEventListener('keydown', event => {
            if (event.key === 'Enter') { event.preventDefault(); createSettingsTag(); }
        }, { signal });
        document.getElementById('settings-tag-list')?.addEventListener('click', async event => {
            const button = event.target.closest('button[data-tag-action]');
            if (!button) return;
            const tag = this.tags.find(item => item.id === button.dataset.tagId);
            if (!tag) return;
            if (button.dataset.tagAction === 'rename') {
                const name = window.prompt('Rename tag:', tag.name)?.trim();
                if (name && name !== tag.name) await tagService.update(this.uid, this.workspaceId, tag.id, { name });
            } else if (button.dataset.tagAction === 'color') {
                const color = window.prompt('Tag color (hex):', tag.color || '#0ea5e9')?.trim();
                if (/^#[0-9a-f]{6}$/i.test(color)) await tagService.update(this.uid, this.workspaceId, tag.id, { color });
            } else if (button.dataset.tagAction === 'delete' && window.confirm(`Delete tag "${tag.name}"? It will be removed from all workspace tasks.`)) {
                await taskService.removeTagFromWorkspace(this.uid, this.workspaceId, tag.id);
                await tagService.delete(this.uid, this.workspaceId, tag.id);
            }
        }, { signal });
        tableSort?.addEventListener('change', async () => {
            this.tablePreferencesChanged = true;
            this.tableSort = tableSort.value;
            this.render();
            await this.persistTablePreferences();
        }, { signal });
        tableSortScope?.addEventListener('change', async () => {
            this.tablePreferencesChanged = true;
            this.tableSortScope = tableSortScope.value;
            this.render();
            await this.persistTablePreferences();
        }, { signal });
        tableDirection?.addEventListener('click', async () => {
            this.tablePreferencesChanged = true;
            this.tableSortDirection = this.tableSortDirection === 'asc' ? 'desc' : 'asc';
            this.render();
            await this.persistTablePreferences();
        }, { signal });
        this.syncTableControls();
        // Add Label logic moving to top bar
        const btnShowAddTop = document.getElementById('btn-show-add-label-top');
        const popoverAdd = document.getElementById('add-label-popover');
        const inputNameTop = document.getElementById('new-label-name');
        const inputColorTop = document.getElementById('new-label-color');
        const btnSaveTop = document.getElementById('btn-save-label');
        const btnCancelTop = document.getElementById('btn-cancel-label');

        if (btnShowAddTop && popoverAdd) {
            btnShowAddTop.addEventListener('click', (e) => {
                e.stopPropagation();
                // Toggle popover visibility
                if (popoverAdd.style.display === 'none' || !popoverAdd.style.display) {
                    popoverAdd.style.display = 'flex';
                    inputNameTop.focus();
                } else {
                    popoverAdd.style.display = 'none';
                }
            }, { signal });

            // Close popover when clicking anywhere outside
            document.addEventListener('click', (e) => {
                if (popoverAdd.style.display === 'flex' && !popoverAdd.contains(e.target) && !btnShowAddTop.contains(e.target)) {
                    popoverAdd.style.display = 'none';
                }
            }, { signal });

            const closePopover = () => {
                inputNameTop.value = '';
                inputColorTop.value = '#6366f1';
                popoverAdd.style.display = 'none';
                btnSaveTop.disabled = false;
                btnSaveTop.textContent = 'Create';
            };

            btnCancelTop.addEventListener('click', closePopover, { signal });

            inputNameTop.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    btnSaveTop.click();
                }
            }, { signal });

            btnSaveTop.addEventListener('click', async () => {
                const name = inputNameTop.value.trim();
                const color = inputColorTop.value;
                if (name) {
                    btnSaveTop.disabled = true;
                    btnSaveTop.textContent = 'Saving...';
                    try {
                        await labelService.create(this.uid, this.workspaceId, name, color);
                        closePopover();
                    } catch (err) {
                        console.error(err);
                        alert('Failed to create label.');
                        btnSaveTop.disabled = false;
                        btnSaveTop.textContent = 'Create';
                    }
                }
            }, { signal });
        }
        // Delegate bucket park action explicitly
        if (this.gridEl) {
            this.gridEl.addEventListener('click', async (e) => {
                const btnPark = e.target.closest('.btn-park-bucket');
                if (btnPark) {
                    e.stopPropagation();
                    const lid = btnPark.getAttribute('data-label-id');
                    if (lid) {
                        try {
                            await labelService.update(this.uid, this.workspaceId, lid, { isParked: true });
                        } catch (err) {
                            console.error("Failed to park label:", err);
                        }
                    }
                }
            }, { signal });
        }

        // Sidebar Navigation Toggles
        const btnNavBoards = document.getElementById('btn-nav-boards');
        const btnNavCompleted = document.getElementById('btn-nav-completed');
        const btnNavArchive = document.getElementById('btn-nav-archive');

        const mainBoardContainer = document.getElementById('main-board-container');
        const completedBoardContainer = document.getElementById('completed-board-container');
        const archiveBoardContainer = document.getElementById('archive-board-container');

        const btnNavBookmarks = document.getElementById('btn-nav-bookmarks');
        const bookmarkBoardContainer = document.getElementById('bookmark-board-container');

        if (btnNavBoards && btnNavCompleted && btnNavArchive && mainBoardContainer && completedBoardContainer && archiveBoardContainer) {

            const activateTab = (tabId) => {
                [btnNavBoards, btnNavCompleted, btnNavArchive].forEach(btn => btn.classList.remove('active'));
                if (btnNavBookmarks) btnNavBookmarks.classList.remove('active');
                [mainBoardContainer, completedBoardContainer, archiveBoardContainer].forEach(container => container.classList.remove('active'));
                if (bookmarkBoardContainer) {
                    bookmarkBoardContainer.classList.remove('active');
                    bookmarkBoardContainer.style.display = 'none';
                }
                const noteBoardContainer = document.getElementById('note-board-container');
                if (noteBoardContainer) {
                    noteBoardContainer.classList.remove('active');
                    noteBoardContainer.style.display = 'none';
                }
                const btnNavNotes = document.getElementById('btn-nav-notes');
                if (btnNavNotes) btnNavNotes.classList.remove('active');

                // Restore left column and task-specific UI when switching away from bookmarks/notes
                const leftColumn = document.querySelector('.left-column');
                if (leftColumn) leftColumn.style.display = 'flex';

                // Swap topbar groups: show task controls, hide bookmark & note controls
                const taskTopbarGroup = document.getElementById('task-topbar-group');
                if (taskTopbarGroup) taskTopbarGroup.style.display = 'flex';

                const bookmarkTopbarGroup = document.getElementById('bookmark-topbar-group');
                if (bookmarkTopbarGroup) bookmarkTopbarGroup.style.display = 'none';

                const noteTopbarGroup = document.getElementById('note-topbar-group');
                if (noteTopbarGroup) noteTopbarGroup.style.display = 'none';

                // Restore global search
                const globalSearch = document.querySelector('.top-bar .search-container');
                if (globalSearch) globalSearch.style.display = 'flex';
                const saveSearch = document.getElementById('btn-save-search');
                if (saveSearch) saveSearch.style.display = this.searchQuery ? 'inline-flex' : 'none';

                // Restore star filter bar
                const starFilterBar = document.getElementById('star-filter-bar');
                if (starFilterBar) starFilterBar.style.display = 'flex';

                if (tabId === 'boards') {
                    btnNavBoards.classList.add('active');
                    mainBoardContainer.classList.add('active');
                    const pageLabel = document.getElementById('workspace-page-label');
                    if (pageLabel) pageLabel.textContent = ' \u2014 Tasks';
                    this.currentView = 'active';
                    this.render();
                } else if (tabId === 'completed') {
                    btnNavCompleted.classList.add('active');
                    completedBoardContainer.classList.add('active');
                    const pageLabel = document.getElementById('workspace-page-label');
                    if (pageLabel) pageLabel.textContent = ' \u2014 Completed';
                    this.currentView = 'completed';
                    this.loadCompletedTasks();
                } else if (tabId === 'archive') {
                    btnNavArchive.classList.add('active');
                    archiveBoardContainer.classList.add('active');
                    const pageLabel = document.getElementById('workspace-page-label');
                    if (pageLabel) pageLabel.textContent = ' \u2014 Archived';
                    this.currentView = 'archived';
                    this.loadArchivedTasks();
                }
            };

            btnNavBoards.addEventListener('click', (e) => {
                e.preventDefault();
                if (typeof closeSidebar === 'function') closeSidebar();
                activateTab('boards');
            }, { signal });

            btnNavCompleted.addEventListener('click', (e) => {
                e.preventDefault();
                if (typeof closeSidebar === 'function') closeSidebar();
                activateTab('completed');
            }, { signal });

            btnNavArchive.addEventListener('click', (e) => {
                e.preventDefault();
                if (typeof closeSidebar === 'function') closeSidebar();
                activateTab('archive');
            }, { signal });
        }

        // ── Global Search Binding ──
        const searchInput = document.getElementById('global-search');
        const searchClearBtn = document.getElementById('btn-clear-search');
        const searchIndicator = document.getElementById('search-indicator');
        const searchIndicatorText = document.getElementById('search-indicator-text');
        const saveSearchBtn = document.getElementById('btn-save-search');
        let searchDebounce = null;

        const updateSearchUI = () => {
            if (this.searchQuery) {
                searchClearBtn.style.display = 'block';
                if (saveSearchBtn) saveSearchBtn.style.display = 'inline-flex';
                searchIndicator.style.display = 'flex';
                searchIndicatorText.textContent = `Filtered by search: '${this.searchQuery}'`;
            } else {
                searchClearBtn.style.display = 'none';
                if (saveSearchBtn) saveSearchBtn.style.display = 'none';
                searchIndicator.style.display = 'none';
                searchInput.value = '';
            }
            this.renderSavedSearches();
            // Trigger render for the active view
            if (this.currentView === 'completed') {
                this.renderCompletedTasks(this.completedTasks);
            } else if (this.currentView === 'archived') {
                this.renderArchivedTasks(this.archivedTasks);
            } else {
                this.render();
            }
        };

        if (searchInput && searchClearBtn && searchIndicator) {
            this.clearSearch = () => {
                clearTimeout(searchDebounce);
                this.setSearchQuery('');
                updateSearchUI();
            };

            searchInput.addEventListener('input', (e) => {
                clearTimeout(searchDebounce);
                searchDebounce = setTimeout(() => {
                    if (signal.aborted) return;
                    this.setSearchQuery(e.target.value.trim());
                    updateSearchUI();
                }, 300);
            }, { signal });

            searchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') {
                    if (this.clearGallerySearch()) {
                        e.preventDefault();
                        e.stopPropagation();
                        searchInput.blur();
                        return;
                    }
                    // Stage 1: If date filters are active, clear them first.
                    // Also clear any typed search text so a second Escape can fully exit.
                    if (this.currentFilterDate || this.currentFilterDateEnd) {
                        if (this.calendar) {
                            this.calendar.clearSelection();
                        } else {
                            this.currentFilterDate = null;
                            this.currentFilterDateEnd = null;
                            this.render();
                        }
                        // Also wipe the typed query so the next Escape exits cleanly
                        this.clearSearch();
                        return;
                    }

                    // Stage 2: No date filters — clear search and blur the input to fully exit
                    this.clearSearch();
                    searchInput.blur();
                }
            }, { signal });

            searchClearBtn.addEventListener('click', () => {
                if (this.clearGallerySearch()) return;
                if (this.currentFilterDate || this.currentFilterDateEnd) {
                    if (this.calendar) {
                        this.calendar.clearSelection();
                    } else {
                        this.currentFilterDate = null;
                        this.currentFilterDateEnd = null;
                        this.render();
                    }
                    return;
                }

                this.clearSearch();
            }, { signal });
        }

        if (saveSearchBtn) {
            saveSearchBtn.addEventListener('click', () => this.saveCurrentSearch(), { signal });
        }

        // Star Filter Toggle
        const btnStarFilter = document.getElementById('btn-star-filter');
        const starFilterIcon = document.getElementById('star-filter-icon');
        const starFilterLabel = document.getElementById('star-filter-label');

        if (btnStarFilter) {
            btnStarFilter.addEventListener('click', () => {
                this.starFilter = !this.starFilter;

                if (this.starFilter) {
                    btnStarFilter.classList.add('active');
                    starFilterIcon.style.color = '#f59e0b';
                    starFilterIcon.style.fontVariationSettings = "'FILL' 1";
                    starFilterLabel.textContent = 'Starred';
                } else {
                    btnStarFilter.classList.remove('active');
                    starFilterIcon.style.color = '';
                    starFilterIcon.style.fontVariationSettings = '';
                    starFilterLabel.textContent = 'Starred';
                }

                this.render();
            }, { signal });
        }

        // ── Search Scope Checkboxes (Completed / Archived) ──
        const chkCompleted = document.getElementById('search-include-completed');
        const chkArchived = document.getElementById('search-include-archived');

        if (chkCompleted) {
            chkCompleted.checked = this.searchIncludeCompleted;
            chkCompleted.addEventListener('change', () => {
                this.searchIncludeCompleted = chkCompleted.checked;
                if (this.searchIncludeCompleted) {
                    // Subscribe to completed tasks for search
                    if (this.unsubSearchCompleted) this.unsubSearchCompleted();
                    this.unsubSearchCompleted = taskService.subscribeCompleted(this.uid, this.workspaceId, this.boardId, (tasks) => {
                        this.searchCompletedTasks = tasks;
                        if (this.searchQuery) this.render();
                        this.renderSavedSearches();
                    });
                } else {
                    if (this.unsubSearchCompleted) this.unsubSearchCompleted();
                    this.unsubSearchCompleted = null;
                    this.searchCompletedTasks = [];
                    if (this.searchQuery) this.render();
                    this.renderSavedSearches();
                }
            }, { signal });
        }

        if (chkArchived) {
            chkArchived.checked = this.searchIncludeArchived;
            chkArchived.addEventListener('change', () => {
                this.searchIncludeArchived = chkArchived.checked;
                if (this.searchIncludeArchived) {
                    // Subscribe to archived tasks for search
                    if (this.unsubSearchArchived) this.unsubSearchArchived();
                    this.unsubSearchArchived = taskService.subscribeArchived(this.uid, this.workspaceId, this.boardId, (tasks) => {
                        this.searchArchivedTasks = tasks;
                        if (this.searchQuery) this.render();
                        this.renderSavedSearches();
                    });
                } else {
                    if (this.unsubSearchArchived) this.unsubSearchArchived();
                    this.unsubSearchArchived = null;
                    this.searchArchivedTasks = [];
                    if (this.searchQuery) this.render();
                    this.renderSavedSearches();
                }
            }, { signal });
        }

        // ── This Week Filter Checkbox ──
        const chkThisWeek = document.getElementById('filter-this-week');
        if (chkThisWeek) {
            chkThisWeek.checked = this.thisWeekFilter;
            chkThisWeek.addEventListener('change', () => {
                this.thisWeekFilter = chkThisWeek.checked;
                this.render();
            }, { signal });
        }

        // ── Past Due Filter Checkbox ──
        const chkPastDue = document.getElementById('filter-past-due');
        if (chkPastDue) {
            chkPastDue.checked = this.pastDueFilter;
            chkPastDue.addEventListener('change', () => {
                this.pastDueFilter = chkPastDue.checked;
                this.render();
            }, { signal });
        }

        // ── Sort All By Date ──
        const btnSortAllDate = document.getElementById('btn-sort-all-date');
        if (btnSortAllDate) {
            btnSortAllDate.addEventListener('click', () => {
                const mode = this.labels.every(label => this.bucketSortModes[label.id] === 'date') ? 'manual' : 'date';
                if (this.viewMode === 'gallery') {
                    this.saveGalleryChanges(this.labels.map(label => [['sortModes', label.id], mode]));
                    return;
                }
                this.labels.forEach(label => { this.bucketSortMode[label.id] = mode; });
                localStorage.setItem(`bucketSortMode_${this.boardId}`, JSON.stringify(this.bucketSortMode));
                this.render();
            }, { signal });
        }


        const zoomSlider = document.getElementById('zoom-slider');
        const zoomInput = document.getElementById('zoom-input');
        const zoomTrigger = document.getElementById('zoom-trigger');
        const zoomTriggerText = document.getElementById('zoom-trigger-text');
        const zoomMenu = document.getElementById('zoom-menu');
        const isMobile = window.matchMedia('(max-width: 768px)').matches;
        if (zoomSlider && this.gridEl) {
            const setZoom = rawValue => {
                const percent = Math.max(50, Math.min(150, Number(rawValue) || 100));
                const zoomVal = percent / 100;
                zoomSlider.value = String(percent);
                if (zoomInput) zoomInput.value = String(percent);
                if (zoomTriggerText) zoomTriggerText.textContent = `${percent}%`;
                if (!isMobile) this.gridEl.style.zoom = String(zoomVal);
                localStorage.setItem('bucketGridZoom', String(zoomVal));
            };
            // Load saved zoom preference — skip applying it on mobile.
            const savedZoom = Number(localStorage.getItem('bucketGridZoom') || '1') * 100;
            setZoom(savedZoom);
            if (!isMobile) {
                this.gridEl.style.zoom = String(savedZoom / 100);
            } else {
                this.gridEl.style.zoom = '';
            }
            zoomSlider.addEventListener('input', e => setZoom(e.target.value), { signal });
            zoomInput?.addEventListener('change', e => setZoom(e.target.value), { signal });
            document.querySelectorAll('[data-zoom]').forEach(button => button.addEventListener('click', () => setZoom(button.dataset.zoom), { signal }));
            zoomTrigger?.addEventListener('click', event => {
                event.stopPropagation();
                zoomMenu.hidden = !zoomMenu.hidden;
                zoomTrigger.setAttribute('aria-expanded', String(!zoomMenu.hidden));
                if (!zoomMenu.hidden) zoomInput?.focus();
            }, { signal });
            document.addEventListener('click', event => {
                if (zoomMenu && zoomTrigger && !zoomMenu.parentElement.contains(event.target)) {
                    zoomMenu.hidden = true;
                    zoomTrigger.setAttribute('aria-expanded', 'false');
                }
            }, { signal });
        }

        // ── Cross-Bucket Move/Add Modal Handlers ──
        const moveAddModal = document.getElementById('move-add-modal');
        const btnMoveAddClose = document.getElementById('btn-move-add-close');
        const btnMoveAddMove = document.getElementById('btn-move-add-move');
        const btnMoveAddAdd = document.getElementById('btn-move-add-add');

        const closeMoveAddModal = () => {
            if (moveAddModal) moveAddModal.classList.remove('active');
            this.pendingMoveAdd = null;
            // Re-render to revert the visually dragged card to its original place if cancelled
            this.render();
        };

        if (btnMoveAddClose) btnMoveAddClose.addEventListener('click', closeMoveAddModal, { signal });

        if (btnMoveAddMove) {
            btnMoveAddMove.addEventListener('click', async () => {
                if (!this.pendingMoveAdd) return;
                const { taskId, sourceLabelId, targetLabelId, targetCardElements } = this.pendingMoveAdd;
                const task = this.tasks.find(t => t.id === taskId);

                if (task) {
                    // Move: Remove source label, add target label
                    const newLabels = task.labels.filter(l => l !== sourceLabelId);
                    if (!newLabels.includes(targetLabelId)) newLabels.push(targetLabelId);

                    const newOrder = { ...task.order };
                    delete newOrder[sourceLabelId]; // remove order from source bucket

                    // Optimistic update
                    task.labels = newLabels;
                    task.order = newOrder;

                    // Update all tasks in target bucket to new order
                    const updates = targetCardElements.map((id, index) => {
                        if (id === taskId) {
                            newOrder[targetLabelId] = index; // add to new order
                            return taskService.update(this.uid, this.workspaceId, this.boardId, taskId, { labels: newLabels, order: newOrder });
                        }
                        const currentTask = this.tasks.find(t => t.id === id);
                        if (currentTask) {
                            const ord = { ...currentTask.order };
                            ord[targetLabelId] = index;
                            currentTask.order = ord;
                            return taskService.update(this.uid, this.workspaceId, this.boardId, id, { order: ord });
                        }
                        return Promise.resolve();
                    });

                    try {
                        await Promise.all(updates);
                    } catch (e) {
                        console.error('Failed to move task:', e);
                    }
                }
                closeMoveAddModal();
            }, { signal });
        }

        if (btnMoveAddAdd) {
            btnMoveAddAdd.addEventListener('click', async () => {
                if (!this.pendingMoveAdd) return;
                const { taskId, targetLabelId, targetCardElements } = this.pendingMoveAdd;
                const task = this.tasks.find(t => t.id === taskId);

                if (task) {
                    // Add: Keep source label, add target label
                    const newLabels = [...task.labels];
                    if (!newLabels.includes(targetLabelId)) newLabels.push(targetLabelId);

                    const newOrder = { ...task.order };
                    // We intentionally keep the source order

                    // Optimistic update
                    task.labels = newLabels;
                    task.order = newOrder;

                    // Update all tasks in target bucket to new order
                    const updates = targetCardElements.map((id, index) => {
                        if (id === taskId) {
                            newOrder[targetLabelId] = index;
                            return taskService.update(this.uid, this.workspaceId, this.boardId, taskId, { labels: newLabels, order: newOrder });
                        }
                        const currentTask = this.tasks.find(t => t.id === id);
                        if (currentTask) {
                            const ord = { ...currentTask.order };
                            ord[targetLabelId] = index;
                            currentTask.order = ord;
                            return taskService.update(this.uid, this.workspaceId, this.boardId, id, { order: ord });
                        }
                        return Promise.resolve();
                    });

                    try {
                        await Promise.all(updates);
                    } catch (e) {
                        console.error('Failed to add task:', e);
                    }
                }
                closeMoveAddModal();
            }, { signal });
        }

        this.setupCalendarDropZone(signal);
    }

    updateSortAllUI() {
        const allByDate = this.labels.length > 0 && this.labels.every(label => this.bucketSortModes[label.id] === 'date');
        document.getElementById('btn-sort-all-date')?.classList.toggle('active', allByDate);
    }

    /**
     * Drag a task card onto a calendar date to reassign its due date.
     */
    setupCalendarDropZone(signal) {
        const calendarSection = document.querySelector('.nav-calendar');
        if (!calendarSection) return;

        // Create shared tooltip element (reused across drags)
        let tooltip = document.getElementById('calendar-drag-tooltip');
        if (!tooltip) {
            tooltip = document.createElement('div');
            tooltip.id = 'calendar-drag-tooltip';
            tooltip.className = 'calendar-drag-tooltip';
            tooltip.style.display = 'none';
            document.body.appendChild(tooltip);
        }

        let currentDropTarget = null;

        const clearDropTarget = () => {
            if (currentDropTarget) {
                currentDropTarget.classList.remove('calendar-drop-target');
                currentDropTarget = null;
            }
            calendarSection.classList.remove('calendar-drag-active');
            tooltip.style.display = 'none';
        };

        calendarSection.addEventListener('dragenter', (e) => {
            if (!e.dataTransfer.types.includes('application/x-task-card')) return;
            calendarSection.classList.add('calendar-drag-active');
        }, { signal });

        calendarSection.addEventListener('dragover', (e) => {
            if (!e.dataTransfer.types.includes('application/x-task-card')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';

            const dayEl = e.target.closest('.calendar-day[data-date-id]');
            if (dayEl !== currentDropTarget) {
                if (currentDropTarget) currentDropTarget.classList.remove('calendar-drop-target');
                currentDropTarget = dayEl;
                if (currentDropTarget) currentDropTarget.classList.add('calendar-drop-target');
            }

            if (dayEl) {
                const dateId = dayEl.getAttribute('data-date-id');
                const [y, m, d] = dateId.split('-').map(Number);
                const label = new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
                tooltip.textContent = `Move to: ${label}`;
                tooltip.style.display = 'block';
                tooltip.style.left = (e.clientX + 14) + 'px';
                tooltip.style.top = (e.clientY - 36) + 'px';
            } else {
                tooltip.style.display = 'none';
            }
        }, { signal });

        calendarSection.addEventListener('dragleave', (e) => {
            if (!calendarSection.contains(e.relatedTarget)) {
                clearDropTarget();
            }
        }, { signal });

        calendarSection.addEventListener('drop', async (e) => {
            e.preventDefault();
            const taskId = e.dataTransfer.getData('application/x-task-card');
            const dropEl = currentDropTarget;
            clearDropTarget();

            if (!taskId || !dropEl) return;

            const dateId = dropEl.getAttribute('data-date-id');
            if (!dateId) return;

            // Get old date for undo
            const task = this.tasks.find(t => t.id === taskId);
            const oldDueDate = task ? task.dueDate : null;

            const [y, m, d] = dateId.split('-').map(Number);
            const newDueDate = new Date(y, m - 1, d).toISOString();

            try {
                await taskService.update(this.uid, this.workspaceId, this.boardId, taskId, { dueDate: newDueDate });
                this.showDateDropToast(taskId, dateId, oldDueDate);
            } catch (err) {
                console.error('Failed to update due date via calendar drop:', err);
            }
        }, { signal });
    }

    showDateDropToast(taskId, newDateId, oldDueDate) {
        // Remove any existing toast
        const existing = document.getElementById('date-drop-toast');
        if (existing) existing.remove();

        const [y, m, d] = newDateId.split('-').map(Number);
        const label = new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

        const toast = document.createElement('div');
        toast.id = 'date-drop-toast';
        toast.className = 'date-drop-toast';
        toast.innerHTML = `<span>Due date set to ${label}</span>`;

        if (oldDueDate !== undefined) {
            const undoBtn = document.createElement('button');
            undoBtn.textContent = 'Undo';
            undoBtn.addEventListener('click', async () => {
                toast.remove();
                try {
                    await taskService.update(this.uid, this.workspaceId, this.boardId, taskId, { dueDate: oldDueDate });
                } catch (err) {
                    console.error('Failed to undo date change:', err);
                }
            });
            toast.appendChild(undoBtn);
        }

        document.body.appendChild(toast);
        setTimeout(() => { if (toast.parentNode) toast.remove(); }, 5000);
    }

    /**
     * Toggle the starred-tasks filter on/off.
     * Called by the global Alt+S keyboard shortcut.
     */
    toggleStarFilter() {
        const btn = document.getElementById('btn-star-filter');
        if (btn) btn.click();
    }

    /**
     * Clear the starred-tasks filter if it is active.
     * Called by the global Escape handler.
     */
    clearStarFilter() {
        if (this.starFilter) {
            const btn = document.getElementById('btn-star-filter');
            if (btn) btn.click();
        }
    }

    clearGallerySearch() {
        if (this.viewMode !== 'gallery' || this.currentView !== 'active' || !this.clearSearch) return false;
        const input = document.getElementById('global-search');
        if (!this.searchQuery && !input?.value.trim()) return false;
        this.clearSearch();
        return true;
    }

    /**
     * Clear ALL active filters (search, star, date) and reset the dashboard view.
     * Called by the global Escape handler.
     * Returns true if any filter was cleared.
     */
    clearAllFilters() {
        if (this.clearGallerySearch()) return true;
        let cleared = false;

        // Clear search
        if (this.searchQuery) {
            this.setSearchQuery('');
            const searchInput = document.getElementById('global-search');
            const searchClearBtn = document.getElementById('btn-clear-search');
            const searchIndicator = document.getElementById('search-indicator');
            if (searchInput) searchInput.value = '';
            if (searchClearBtn) searchClearBtn.style.display = 'none';
            if (searchIndicator) searchIndicator.style.display = 'none';
            cleared = true;
        }

        // Clear star filter
        if (this.starFilter) {
            this.starFilter = false;
            const btnStarFilter = document.getElementById('btn-star-filter');
            const starFilterIcon = document.getElementById('star-filter-icon');
            const starFilterLabel = document.getElementById('star-filter-label');
            if (btnStarFilter) btnStarFilter.classList.remove('active');
            if (starFilterIcon) {
                starFilterIcon.style.color = '';
                starFilterIcon.style.fontVariationSettings = '';
            }
            if (starFilterLabel) starFilterLabel.textContent = 'Starred';
            cleared = true;
        }

        if (this.tagFilter) {
            this.tagFilter = '';
            const tagFilter = document.getElementById('tag-filter');
            if (tagFilter) tagFilter.value = '';
            cleared = true;
        }

        // Clear date filter
        if (this.currentFilterDate || this.currentFilterDateEnd) {
            if (this.calendar) {
                this.calendar.clearSelection();
            } else {
                this.currentFilterDate = null;
                this.currentFilterDateEnd = null;
            }
            cleared = true;
        }

        if (cleared) {
            this.render();
        }

        return cleared;
    }

    escapeHtml(unsafe) {
        if (!unsafe) return '';
        return unsafe
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#039;");
    }

    formatDate(dateString) {
        if (!dateString) return '';
        // Prevent local timezone shifting by isolating YYYY-MM-DD and parsing directly
        const [y, m, d] = dateString.split('T')[0].split('-');
        const date = new Date(y, m - 1, d);
        return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    }

    // =========================================================
    // COMPLETED TASKS VIEW DEDICATED LOGIC
    // =========================================================
    loadCompletedTasks() {
        const listContainer = document.getElementById('completed-tasks-list');
        if (!listContainer) return;

        listContainer.innerHTML = '<div class="empty-state">Loading completed tasks...</div>';

        // Subscribe strictly when viewing
        if (this.unsubCompletedTasks) this.unsubCompletedTasks();

        this.unsubCompletedTasks = taskService.subscribeCompleted(this.uid, this.workspaceId, this.boardId, (tasks) => {
            this.completedTasks = tasks;
            this.renderCompletedTasks(tasks);
        });
    }

    filterTaskByQuery(task, query) {
        if (!query) return true;
        const q = query.toLowerCase();

        // Check Title
        if (task.title && task.title.toLowerCase().includes(q)) return true;

        // Check Description
        if (task.description && task.description.toLowerCase().includes(q)) return true;

        // Check Comments
        if (task.comments && Array.isArray(task.comments)) {
            if (task.comments.some(c => c.text && c.text.toLowerCase().includes(q))) return true;
        }

        // Check Labels
        if (task.labels && Array.isArray(task.labels)) {
            const labelObjs = this.labels.filter(l => task.labels.includes(l.id));
            if (labelObjs.some(l => l.name && l.name.toLowerCase().includes(q))) return true;
        }

        if (task.tags && Array.isArray(task.tags)) {
            const tagObjs = this.tags.filter(tag => task.tags.includes(tag.id));
            if (tagObjs.some(tag => tag.name && tag.name.toLowerCase().includes(q))) return true;
        }

        // Check Attachments
        if (task.attachments && Array.isArray(task.attachments)) {
            if (task.attachments.some(a => a.name && a.name.toLowerCase().includes(q))) return true;
        }

        return false;
    }

    renderCompletedTasks(tasks) {
        // Apply Search Query if active
        if (this.searchQuery) {
            tasks = tasks.filter(t => this.filterTaskByQuery(t, this.searchQuery));
        }

        const listContainer = document.getElementById('completed-tasks-list');
        if (!listContainer) return;

        if (tasks.length === 0) {
            listContainer.innerHTML = `
                <div class="empty-state" style="padding: 40px; text-align: center; color: var(--text-muted);">
                    <span class="material-symbols-outlined" style="font-size: 48px; margin-bottom: 16px; opacity: 0.5;">check_circle</span>
                    <div>No completed tasks found!</div>
                </div>
            `;
            return;
        }

        let html = '';
        tasks.forEach(task => {
            const completedDateStr = task.completedAt ? new Date(task.completedAt).toLocaleDateString() : 'Unknown';
            const originalBucketName = this.labels.find(l => task.labels && task.labels.includes(l.id))?.name || 'No Label';

            html += `
                <div class="task-card" data-task-id="${task.id}" style="display: flex; flex-direction: row; align-items: center; justify-content: space-between; padding: 12px 16px; border-left: 4px solid var(--success); cursor: pointer;">
                    <div style="display: flex; flex-direction: column; gap: 4px;">
                        <span style="font-weight: 600; font-size: 1rem; color: var(--text-primary); text-decoration: line-through; opacity: 0.7;">${this.escapeHtml(task.title)}</span>
                        <div style="display: flex; gap: 16px; font-size: 0.8rem; color: var(--text-muted);">
                            <span><span class="material-symbols-outlined" style="font-size: 14px; vertical-align: text-bottom;">folder</span> ${this.escapeHtml(originalBucketName)}</span>
                            <span><span class="material-symbols-outlined" style="font-size: 14px; vertical-align: text-bottom;">done_all</span> Finished: ${completedDateStr}</span>
                        </div>
                    </div>
                    <div>
                        <button class="btn btn-sm btn-outline btn-restore-task" data-task-id="${task.id}" data-tooltip="Restore to Main Board" style="display: flex; align-items: center; gap: 4px;">
                            <span class="material-symbols-outlined" style="font-size: 16px;">settings_backup_restore</span> Restore
                        </button>
                    </div>
                </div>
            `;
        });

        listContainer.innerHTML = `<div style="display: flex; flex-direction: column; gap: 8px;">${html}</div>`;

        // Bind Open Task Modal event
        const completedTaskCards = listContainer.querySelectorAll('.task-card');
        completedTaskCards.forEach(card => {
            card.addEventListener('click', (e) => {
                // Ignore if clicked on the restore button
                if (e.target.closest('.btn-restore-task')) return;
                const taskId = card.getAttribute('data-task-id');
                if (window.currentTaskModal) {
                    window.currentTaskModal.open(taskId);
                }
            });
        });

        // Bind Restore events
        const restoreBtns = listContainer.querySelectorAll('.btn-restore-task');
        restoreBtns.forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const taskId = btn.getAttribute('data-task-id');
                try {
                    // Stripping completed flag and completedAt restores it naturally to the Main Board queries
                    await taskService.update(this.uid, this.workspaceId, this.boardId, taskId, {
                        completed: false,
                        completedAt: null,
                        restoredAt: new Date().toISOString()
                    });
                } catch (err) {
                    console.error('Failed to restore task:', err);
                }
            });
        });
    }

    renderParkedLabels(parkedLabels) {
        const container = document.getElementById('parked-labels-container');
        if (!container) return;

        container.innerHTML = '';

        parkedLabels.forEach(label => {
            const chip = document.createElement('div');
            chip.className = 'parked-label-chip';
            chip.style.cssText = `
                display: flex;
                align-items: center;
                gap: 6px;
                padding: 4px 12px;
                background-color: var(--bg-surface);
                border: 1px solid var(--border-light);
                border-left: 3px solid ${label.color || '#6366f1'};
                border-radius: var(--radius-full);
                font-size: 0.8rem;
                font-weight: 500;
                color: var(--text-primary);
                cursor: pointer;
                box-shadow: var(--shadow-sm);
                transition: transform var(--transition-fast), box-shadow var(--transition-fast), border-color var(--transition-fast);
            `;
            chip.title = "Restore to Main Board";
            chip.innerHTML = `
                <span class="material-symbols-outlined" style="font-size: 14px; color: var(--text-muted); pointer-events: none;">visibility</span>
                <span style="pointer-events: none;">${this.escapeHtml(label.name)}</span>
            `;

            // Hover effects
            chip.onmouseover = () => {
                chip.style.transform = 'translateY(-1px)';
                chip.style.boxShadow = 'var(--shadow-md)';
                chip.style.borderColor = label.color || 'auto';
            };
            chip.onmouseout = () => {
                chip.style.transform = 'none';
                chip.style.boxShadow = 'var(--shadow-sm)';
                chip.style.borderColor = 'var(--border-light)';
            };

            // Click to restore
            chip.onclick = async () => {
                try {
                    await labelService.update(this.uid, this.workspaceId, label.id, { isParked: false });
                } catch (e) {
                    console.error("Failed to restore parked label:", e);
                }
            };

            container.appendChild(chip);
        });
    }

    renderParkedTasksTray() {
        const tray = document.getElementById('parked-tasks-tray');
        const list = document.getElementById('parked-tasks-list');
        const countEl = document.getElementById('parked-tasks-count');
        if (!tray || !list) return;

        // Only show task tray when in the tasks view
        const mainContainer = document.getElementById('main-board-container');
        if (!mainContainer || !mainContainer.classList.contains('active')) {
            tray.style.display = 'none';
            return;
        }

        const parkedTasks = this.tasks
            .filter(t => t.parked === true)
            .sort((a, b) => (a.parkedOrder || 0) - (b.parkedOrder || 0));
        const mainEl = document.querySelector('main');

        if (parkedTasks.length === 0) {
            tray.style.display = 'none';
            if (mainEl) mainEl.classList.remove('has-parked-tray');
            document.body.classList.remove('has-parked-tray');
            return;
        }

        tray.style.display = 'flex';
        if (mainEl) mainEl.classList.add('has-parked-tray');
        document.body.classList.add('has-parked-tray');
        if (countEl) countEl.textContent = parkedTasks.length;

        list.innerHTML = '';
        parkedTasks.forEach(task => {
            const chip = document.createElement('div');
            chip.className = 'parked-task-chip';
            chip.setAttribute('data-task-id', task.id);
            chip.draggable = true;

            // Bucket color from primary label
            const primaryLabel = task.labels && task.labels.length > 0
                ? this.labels.find(l => l.id === task.labels[0])
                : null;
            const bucketColor = primaryLabel ? primaryLabel.color : '#6366f1';
            chip.style.borderLeft = `3px solid ${bucketColor}`;

            chip.innerHTML = `
                <span class="parked-task-title">${this.escapeHtml(task.title)}</span>
                <button class="btn-unpark-task" data-task-id="${task.id}" title="Return to bucket">
                    <span class="material-symbols-outlined" style="font-size: 14px;">close</span>
                </button>
            `;

            // Click chip -> open in task detail
            chip.addEventListener('click', (e) => {
                if (e.target.closest('.btn-unpark-task')) return;
                if (window.currentTaskModal) {
                    window.currentTaskModal.open(task.id);
                }
            });

            // X button -> remove from tray (unpark)
            const unparkBtn = chip.querySelector('.btn-unpark-task');
            unparkBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                try {
                    await taskService.update(this.uid, this.workspaceId, this.boardId, task.id, { parked: false });
                } catch (err) {
                    console.error('Failed to unpark task:', err);
                }
            });

            list.appendChild(chip);
        });

        // ── Drag-and-drop reordering for parked task chips ──
        let parkedDragThrottle = null;
        let parkedLastSwapTarget = null;
        let parkedAutoScrollRAF = null;

        const chips = list.querySelectorAll('.parked-task-chip');
        chips.forEach(chip => {
            chip.addEventListener('dragstart', (e) => {
                requestAnimationFrame(() => chip.classList.add('dragging'));
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('application/x-parked-task', chip.getAttribute('data-task-id'));
                parkedLastSwapTarget = null;
            });

            chip.addEventListener('dragend', async () => {
                chip.classList.remove('dragging');
                parkedLastSwapTarget = null;
                parkedDragThrottle = null;
                if (parkedAutoScrollRAF) {
                    cancelAnimationFrame(parkedAutoScrollRAF);
                    parkedAutoScrollRAF = null;
                }

                // Persist new order
                const orderedChips = Array.from(list.querySelectorAll('.parked-task-chip'));
                const updates = orderedChips.map((c, index) => {
                    const taskId = c.getAttribute('data-task-id');
                    return taskService.update(this.uid, this.workspaceId, this.boardId, taskId, { parkedOrder: index });
                });
                try {
                    await Promise.all(updates);
                } catch (err) {
                    console.error('Failed to update parked task order:', err);
                }
            });
        });

        list.addEventListener('dragover', (e) => {
            // Only handle parked-task drags
            if (!e.dataTransfer.types.includes('application/x-parked-task')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';

            // Auto-scroll near edges
            const listRect = list.getBoundingClientRect();
            const edgeZone = 40;
            const scrollSpeed = 6;
            if (parkedAutoScrollRAF) cancelAnimationFrame(parkedAutoScrollRAF);
            if (e.clientX < listRect.left + edgeZone) {
                (function scrollLeft() {
                    list.scrollLeft -= scrollSpeed;
                    parkedAutoScrollRAF = requestAnimationFrame(scrollLeft);
                })();
            } else if (e.clientX > listRect.right - edgeZone) {
                (function scrollRight() {
                    list.scrollLeft += scrollSpeed;
                    parkedAutoScrollRAF = requestAnimationFrame(scrollRight);
                })();
            } else {
                parkedAutoScrollRAF = null;
            }

            // Throttle swap logic
            if (parkedDragThrottle) return;
            parkedDragThrottle = setTimeout(() => { parkedDragThrottle = null; }, 50);

            const dragging = list.querySelector('.parked-task-chip.dragging');
            if (!dragging) return;

            const target = e.target.closest('.parked-task-chip:not(.dragging)');
            if (!target || target === parkedLastSwapTarget) return;

            const children = Array.from(list.children);
            const draggedIdx = children.indexOf(dragging);
            const targetIdx = children.indexOf(target);
            if (draggedIdx === targetIdx) return;

            parkedLastSwapTarget = target;
            if (draggedIdx < targetIdx) {
                list.insertBefore(dragging, target.nextSibling);
            } else {
                list.insertBefore(dragging, target);
            }
        });

        // Stop auto-scroll when drag leaves the list
        list.addEventListener('dragleave', () => {
            if (parkedAutoScrollRAF) {
                cancelAnimationFrame(parkedAutoScrollRAF);
                parkedAutoScrollRAF = null;
            }
        });
    }

    // =========================================================
    // ARCHIVED TASKS VIEW DEDICATED LOGIC
    // =========================================================
    loadArchivedTasks() {
        const listContainer = document.getElementById('archived-tasks-list');
        if (!listContainer) return;

        listContainer.innerHTML = '<div class="empty-state">Loading archived tasks...</div>';

        if (this.unsubArchivedTasks) this.unsubArchivedTasks();

        this.unsubArchivedTasks = taskService.subscribeArchived(this.uid, this.workspaceId, this.boardId, (tasks) => {
            this.archivedTasks = tasks;
            this.renderArchivedTasks(tasks);
        });

        const btnPermanentDelete = document.getElementById('btn-delete-old-archive');
        if (btnPermanentDelete) {
            // Remove previous listeners using clone trick
            const newBtn = btnPermanentDelete.cloneNode(true);
            btnPermanentDelete.replaceWith(newBtn);

            newBtn.addEventListener('click', async () => {
                const months = 6;
                if (confirm(`Are you sure you want to permanently delete all archived tasks older than ${months} months? This action cannot be undone.`)) {
                    try {
                        const count = await taskService.deleteOldArchivedTasks(this.uid, this.workspaceId, this.boardId, months);
                        alert(`Successfully permanently deleted ${count} tasks.`);
                    } catch (e) {
                        console.error("Error permanently deleting tasks:", e);
                        alert("Failed to delete tasks. See console for details.");
                    }
                }
            });
        }
    }

    renderArchivedTasks(tasks) {
        if (this.searchQuery) {
            tasks = tasks.filter(t => this.filterTaskByQuery(t, this.searchQuery));
        }

        const listContainer = document.getElementById('archived-tasks-list');
        if (!listContainer) return;

        if (tasks.length === 0) {
            listContainer.innerHTML = `
                <div class="empty-state" style="padding: 40px; text-align: center; color: var(--text-muted);">
                    <span class="material-symbols-outlined" style="font-size: 48px; margin-bottom: 16px; opacity: 0.5;">inventory</span>
                    <div>No archived tasks found!</div>
                </div>
            `;
            return;
        }

        let html = '';
        tasks.forEach(task => {
            const archivedDateStr = task.archivedAt ? new Date(task.archivedAt.toMillis ? task.archivedAt.toMillis() : task.archivedAt).toLocaleDateString() : 'Unknown';
            const originalBucketName = this.labels.find(l => task.labels && task.labels.includes(l.id))?.name || 'No Label';

            html += `
                <div class="task-card" data-task-id="${task.id}" style="display: flex; flex-direction: row; align-items: center; justify-content: space-between; padding: 12px 16px; border-left: 4px solid var(--text-muted); cursor: pointer; opacity: 0.85;">
                    <div style="display: flex; flex-direction: column; gap: 4px;">
                        <span style="font-weight: 600; font-size: 1rem; color: var(--text-primary);">${this.escapeHtml(task.title)}</span>
                        <div style="display: flex; gap: 16px; font-size: 0.8rem; color: var(--text-muted);">
                            <span><span class="material-symbols-outlined" style="font-size: 14px; vertical-align: text-bottom;">folder</span> ${this.escapeHtml(originalBucketName)}</span>
                            <span><span class="material-symbols-outlined" style="font-size: 14px; vertical-align: text-bottom;">archive</span> Archived: ${archivedDateStr}</span>
                        </div>
                    </div>
                    <div>
                        <button class="btn btn-sm btn-outline btn-restore-task" data-task-id="${task.id}" data-tooltip="Unarchive to Main Board" style="display: flex; align-items: center; gap: 4px;">
                            <span class="material-symbols-outlined" style="font-size: 16px;">unarchive</span> Restore
                        </button>
                    </div>
                </div>
            `;
        });

        listContainer.innerHTML = `<div style="display: flex; flex-direction: column; gap: 8px;">${html}</div>`;

        // Bind Open Task Modal event
        const taskCards = listContainer.querySelectorAll('.task-card');
        taskCards.forEach(card => {
            card.addEventListener('click', (e) => {
                if (e.target.closest('.btn-restore-task')) return;
                const taskId = card.getAttribute('data-task-id');
                if (window.currentTaskModal) {
                    window.currentTaskModal.open(taskId);
                }
            });
        });

        // Bind Restore events
        const restoreBtns = listContainer.querySelectorAll('.btn-restore-task');
        restoreBtns.forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const taskId = btn.getAttribute('data-task-id');
                try {
                    await taskService.unarchive(this.uid, this.workspaceId, this.boardId, taskId);
                } catch (err) {
                    console.error('Failed to unarchive task:', err);
                }
            });
        });
    }
}
