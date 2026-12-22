let hoveredElement = null;
let closeTooltipTimer = null;

// When hovering over any element of the tooltip hierarchy
$(document).on("mouseenter", ".tooltip", function (e) {
    const tooltip = $(this);
    const tooltipText = tooltip.find(".tooltip-text");

    // Adjust the tooltip text position and show it only if the hovered element is the icon
    if (tooltipText.length) {
        // Remove the anchor name from every tooltip element to ensure the text doesn't appear next to other icons
        $(".tooltip").css("anchor-name", "");
        
        const anchorName = "--tooltip-anchor";
        tooltip.css("anchor-name", anchorName);
        tooltipText.css("position-anchor", anchorName);

        tooltipText.fadeIn(100);
    }

    // Only if the hovered element is in the same hierarchy as the 
    // last one, stop the close timer to avoid hiding the tooltip text
    if (hoveredElement == this) {
        clearTimeout(closeTooltipTimer);
    }
    hoveredElement = this;
});

// When hovering out of any element of the tooltip hierarchy
$(document).on("mouseleave", ".tooltip", function (e) {
    // Start a timer just in case the element of is hovered out to hover over another 
    // element of the same hierarchy, in which case the tooltip text shouldn't hide
    closeTooltipTimer = setTimeout(() => {
        const tooltipText = $(this).find(".tooltip-text");
        tooltipText.css("pointer-events", "none");
        tooltipText.fadeOut(100, () => {
            tooltipText.css("pointer-events", "unset");
            hoveredElement = null;
        });
    }, 100);
});
