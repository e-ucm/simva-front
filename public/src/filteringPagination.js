let rows = 0;

// When resizing the window, check the layout updates
$(window).on("resize", () => {
    requestAnimationFrame(() => {
        const areas = $("body").css("grid-template-areas");
        rows = areas.split('" "').length;
    });
});

/**
 * Class that defines the basic behavior for handling the parameters of the filtering and pagination of a specific element 
 */
class FilteringPagination {
    /**
     * @param {object} $rootElem - jquery object reference of the root element in the hierarchy of the filtering and pagination elements
     */
    constructor($rootElem) {
        this.$searchBar = $rootElem.find(".filtering-search-bar");
        this.$sortBy = $rootElem.find(".filtering-sort-by");
        this.$status = $rootElem.find(".filtering-status");
        
        this.showAtOnce = 1;        // Maximum amount of results that will be returned on each search
        this.currentPage = 1;       // "Page" from where the search will take the results (used to calculate skip and limit)
        this.totalResults = 1;      // Amount of results available for the search
        this.totalPages = 0;

        // Default callbacks. To change their behavior, a function needs to be asigned as their value
        this.updateSearchCallback = () => { };      // Called when updating a search to get new results
        this.checkBottomReached = false;            // Allow/block checking if the page is scrolled all the way down 
                                                    // (to prevent it from instantly updating the current page number 
                                                    // after repainting the results, which makes it skip the first page)

        this.checkLoadMore = () => { return true; } // Called to check extra conditions to know when to load more results
        this.loadMoreCallback = () => { };          // Called to load more results in the current search

        this.searchTimerInterval = 300;     // Time in ms to wait before performing a search update
        this.searchTimer = null;

        // Object that defines the parameters that will be passed to the api calls as a query
        // The default parameters common all calls are:
        // - skip (pagination)
        // - limit (pagination)
        // - searchString (filtering)
        // - orderBy (filtering)
        // - order (filtering)
        // Other parameters that are exclusive to certain calls are searchTags or status
        // When calling the /count endpoints, only searchString and the exclusive parameters will be taken into account
        this.searchParams = { };


        // If the grid template has 2 rows (header and sidebar-content) scroll the window
        $(window).scroll(() => {
            if (rows === 2) {
                this.bottomReached();
            }
        });
        
        // If the grid template has 3 rows (header, content and footer) scroll the .content
        $(".content").scroll((e) => {
            if (rows === 3) {
                this.bottomReached();
            }
        });
        

        this.$searchBar.on("input", () => {
            this.resetSearchTimer();
        });

        this.$sortBy.on("change", () => {
            this.resetSearchTimer();
        });

        if (this.$status.length) {
            this.$status.on("change", () => {
                this.resetSearchTimer();
            });
        }
    }

    // Update the search parameters
    updateSearchOptions() {
        this.totalPages = Math.ceil(this.totalResults / this.showAtOnce);

        if (this.totalPages < 1) {
            this.totalPages = 1;
        }
        
        if (this.currentPage > this.totalPages) {
            this.currentPage = this.totalPages;
        }
        else if (this.currentPage < 1) {
            this.currentPage = 1;
        }

        this.searchParams.skip = (this.currentPage - 1) * this.showAtOnce;
        this.searchParams.limit = this.showAtOnce;
        this.searchParams.searchString = this.$searchBar.val().trim().toLowerCase() || "";
        this.searchParams.orderBy = this.$sortBy.val() || "id";
        this.searchParams.order = this.$sortBy.find("option:selected").data("order") || "desc";

        if (this.$status.length) {
            this.searchParams.status = this.$status.val() || "";
        }
    }

    // Update the search parameters and call the update function
    updateSearch() {
        this.checkBottomReached = false;
        this.currentPage = 1;
        this.updateSearchOptions();
        this.updateSearchCallback();
    }

    // Check if the page has been scrolled all the way down to load more results
    bottomReached() {
        if (this.checkBottomReached) {
            // Calculate the distance to the bottom
            // IMPORTANT: $(window).scrollTop(), $(document).height() and $(window).height() 
            // behave differently on different browsers so jquery can't be used to calculate
            // if the page is scrolled all the way to the bottom
            const { scrollHeight, scrollTop, clientHeight } = rows === 2 ? document.documentElement : $(".content")[0];
            const distanceToBottom = scrollHeight - scrollTop - clientHeight;
            
            if (Math.abs(distanceToBottom) < 1) {
                // If there are still pages to load, update the current page and load more
                if (this.currentPage < this.totalPages && this.checkLoadMore()) {
                    this.currentPage++;
                    this.updateSearchOptions();
                    this.loadMoreCallback();
                }
            }
        }
    }
    
    // Before updating the search results, wait a certain time to ensure the user is done changing parameters
    resetSearchTimer() {
        clearTimeout(this.searchTimer);
        this.searchTimer = setTimeout(() => {
            this.updateSearch();
        }, this.searchTimerInterval);
    }
}